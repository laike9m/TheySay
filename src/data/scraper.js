const { BACKGROUND_FETCH_INTERVAL_MS } = require('../core/constants');
const { randomBetween, sleep, showToast, isNetworkOnline, canReachHost } = require('../core/utils');
const {
  getPostKey,
  processAndSortPosts,
  ensureSlotReadTracking,
  recordSlotReadPosts,
  shouldMarkScrapedItemUnread,
  resetSlotReadTracking,
  doesPostMatchFilterKeywords,
  filterPostsByKeywords,
  filterDeletedPosts
} = require('../core/post');
const {
  saveHandles,
  getLastFetchTime,
  saveLastFetchTime,
  getLastFetchTimeTwitter,
  saveLastFetchTimeTwitter,
  getLastFetchTimeDiscord,
  saveLastFetchTimeDiscord,
  getLastFetchTimeThreads,
  saveLastFetchTimeThreads,
  getTwitterIntervalMinutes,
  getDiscordIntervalMinutes,
  getThreadsIntervalMinutes,
  getFilterKeywords
} = require('../core/storage');
const {
  getOrCreateSlotWebview,
  waitForWebviewReady,
  loadWebviewTarget,
  executeWebviewScript,
  buildReactTweetMetaHelperSource
} = require('./webview');
const {
  updateSlotAvatar,
  updateSlotSourceUI,
  updateSlotExpiredUI,
  updateSlotFetchTimeUI,
  showSlotLoading,
  showSlotError,
  renderSlotPosts,
  persistSlot,
  archiveSlotScrapedData,
  restoreSlotFromTargetCache,
  hydrateSlotTargetTracking,
  closeSlotSourceDropdown,
  showSlotSourceDropdown,
  applyPlatformSelectionAndFetch
} = require('../ui/slot');
const { markPlatformLoginExpired } = require('../ui/auth');
const {
  SOURCE_DISCORD,
  SOURCE_THREADS,
  SOURCE_TWITTER,
  detectSourceType,
  isAmbiguousBareHandle,
  probeHandlePlatforms,
  formatThreadsSlotInput,
  normalizeTwitterHandle
} = require('../core/source');
const { fetchDiscordSlot } = require('./discord');
const { fetchThreadsSlot } = require('./threads');
const { notifySlotNewMessages } = require('../ui/notification');
const { t } = require('../core/i18n');

function buildExtractionScript(handle) {
  const cleanHandle = String(handle || '').replace(/^@/, '').toLowerCase().trim();
  const errRateLimit = JSON.stringify(t('scraper.rateLimit'));
  const errCaptcha = JSON.stringify(t('scraper.captchaRequired'));
  const errNotExist = JSON.stringify(t('scraper.accountNotExist'));
  const errSuspended = JSON.stringify(t('scraper.accountSuspended'));
  const errProtected = JSON.stringify(t('scraper.accountProtected'));
  const errNotLoggedIn = JSON.stringify(t('scraper.notLoggedIn'));
  const mediaOnlyFallback = JSON.stringify(t('scraper.mediaOnlyFallback'));
  return `
  (() => {
    try {
      const targetHandle = ${JSON.stringify(cleanHandle)};
      const bodyText = document.body ? document.body.innerText : '';
      
      if (bodyText.includes("Rate limit exceeded") || bodyText.includes("超出频率限制")) {
        return { error: ${errRateLimit} };
      }
      if (document.querySelector('iframe[src*="arkose"]') || document.querySelector('iframe[src*="challenge"]') || bodyText.includes("Confirm you’re human") || bodyText.includes("请确认您是真人")) {
        return { error: ${errCaptcha} };
      }

      if (bodyText.includes("This account doesn’t exist") || bodyText.includes("此账号不存在")) {
        return { error: ${errNotExist} };
      }
      if (bodyText.includes("Account suspended") || bodyText.includes("账号已被冻结")) {
        return { error: ${errSuspended} };
      }
      if (bodyText.includes("These posts are protected") || bodyText.includes("这些帖子已受保护") || bodyText.includes("此账号已设置私密")) {
        return { error: ${errProtected} };
      }
      if (location.pathname.includes('/login') || location.pathname.includes('/i/flow/login')) {
        return { error: ${errNotLoggedIn}, loginRedirect: true };
      }

      const allArticles = Array.from(document.querySelectorAll('article[data-testid="tweet"], article'));
      const articles = allArticles.filter(a => !a.parentElement.closest('article'));
      if (!articles || articles.length === 0) {
        return { pending: true };
      }

      // Extract user profile avatar URL strictly matching targetHandle
      let avatarUrl = '';

      if (targetHandle) {
        // 1. Check profile header photo link: <a href="/handle/photo"> or <a href="/handle/photo?xxx">
        const photoImgs = Array.from(document.querySelectorAll('a[href*="/photo"] img'));
        for (const img of photoImgs) {
          const a = img.closest('a');
          const href = a ? (a.getAttribute('href') || '') : '';
          // Make sure it is the target user's profile photo (e.g. /sama/photo) and not inside a post
          if (href.toLowerCase().includes('/' + targetHandle + '/photo') && !img.closest('article')) {
            if (img.src && !img.src.includes('default_profile')) {
              avatarUrl = img.src;
              break;
            }
          }
        }

        // 2. Check profile avatar by alt="@handle" or alt="handle" (excluding sidebar and recommendations)
        if (!avatarUrl) {
          const profileImgs = Array.from(document.querySelectorAll('img[src*="profile_images"]'));
          for (const img of profileImgs) {
            if (img.closest('aside') || img.closest('[data-testid="sidebarColumn"]')) continue;
            const alt = (img.getAttribute('alt') || '').toLowerCase();
            if (alt === '@' + targetHandle || alt === targetHandle || alt.includes('@' + targetHandle)) {
              if (img.src && !img.src.includes('default_profile')) {
                avatarUrl = img.src;
                break;
              }
            }
          }
        }

        // 3. Check author's own post avatar: article where the avatar link specifically points to /handle
        if (!avatarUrl) {
          for (const article of articles) {
            const authorAvatarImg = article.querySelector(\`[data-testid="Tweet-User-Avatar"] a[href^="/\${targetHandle}" i] img, [data-testid="Tweet-User-Avatar"] a[href="/\${targetHandle}" i] img\`);
            if (authorAvatarImg && authorAvatarImg.src && !authorAvatarImg.src.includes('default_profile')) {
              avatarUrl = authorAvatarImg.src;
              break;
            }
          }
        }
      }

      // 4. Fallback: Generic profile header photo link (only in primaryColumn/header, NEVER in posts or sidebar)
      if (!avatarUrl) {
        const headerImg = document.querySelector('header a[href$="/photo"] img, [data-testid="primaryColumn"] a[href$="/photo"] img, a[href$="/photo"] img');
        if (headerImg && !headerImg.closest('article') && !headerImg.closest('aside') && !headerImg.closest('[data-testid="sidebarColumn"]')) {
          if (headerImg.src && !headerImg.src.includes('default_profile')) {
            avatarUrl = headerImg.src;
          }
        }
      }

      const readTweetText = function(root) {
        if (!root) return '';
        let out = '';
        const walk = function(node) {
          const kids = node.childNodes;
          for (let i = 0; i < kids.length; i++) {
            const n = kids[i];
            if (n.nodeType === 3) {
              out += n.nodeValue;
            } else if (n.nodeType === 1) {
              const tag = n.tagName.toLowerCase();
              if (n.getAttribute && n.getAttribute('data-testid') === 'tweet-text-show-more-link') {
                continue;
              }
              if (tag === 'img') {
                out += (n.getAttribute('alt') || '');
              } else if (tag === 'br') {
                out += '\\n';
              } else {
                walk(n);
              }
            }
          }
        };
        walk(root);
        return out.trim();
      };

      ${buildReactTweetMetaHelperSource()}

      const items = [];
      for (const article of articles) {
        const timeEl = article.querySelector('time');
        const userNameEl = article.querySelector('[data-testid="User-Name"]');
        const statusLink = (timeEl && timeEl.closest('a[href*="/status/"]')) ||
          (userNameEl && userNameEl.querySelector('a[href*="/status/"]')) ||
          article.querySelector('a[href*="/status/"]');
        const postUrl = statusLink ? statusLink.getAttribute('href') : '';
        const mainStatusMatch = postUrl ? postUrl.match(/\\/status\\/(\\d+)/) : null;
        const mainStatusId = mainStatusMatch ? mainStatusMatch[1] : '';

        let textEl = article.querySelector('[data-testid="tweetText"]');
        if (!textEl) {
          const fallbackTextEl = article.querySelector('[class*="whitespace-pre-wrap"]:not(a)');
          if (fallbackTextEl && !fallbackTextEl.closest('[data-testid="tombstone"]')) {
            textEl = fallbackTextEl;
          }
        }

        let isPinned = false;
        let isRetweet = false;
        const socialContext = article.querySelector('[data-testid="socialContext"]');
        if (socialContext) {
          const scText = socialContext.innerText || '';
          if (scText.includes("Pinned") || scText.includes("置顶")) isPinned = true;
          if (scText.includes("reposted") || scText.includes("Retweeted") || scText.includes("转推")) isRetweet = true;
        } else {
          const topText = article.innerText.slice(0, 100);
          if (topText.includes("Pinned") || topText.includes("置顶")) isPinned = true;
          if (topText.includes("reposted") || topText.includes("Retweeted") || topText.includes("转推")) isRetweet = true;
        }

        let displayName = '';
        let userHandle = '';
        if (userNameEl) {
          const rawUserName = userNameEl.innerText || '';
          const lines = rawUserName.split(/\\r?\\n+/).map(function(s) { return s.trim(); }).filter(Boolean);
          if (lines.length > 0) {
            displayName = lines[0].replace(/[\\r\\n]+/g, ' ').trim();
          }
          const foundHandle = lines.find(function(s) { return s.startsWith('@'); });
          if (foundHandle) {
            userHandle = foundHandle.replace(/[\\r\\n]+/g, '').trim();
          }
        }
        if (!userHandle || !displayName) {
          const authorLinks = Array.from(article.querySelectorAll('a[href^="/"]'));
          for (const a of authorLinks) {
            const t = a.innerText.trim();
            if (t.startsWith('@') && !userHandle) {
              userHandle = t;
            } else if (t && !displayName && !a.href.includes('/status/') && !a.querySelector('img')) {
              displayName = t;
            }
          }
        }

        const reactMeta = extractReactTweetMeta(article, mainStatusId);
        let extractedText = textEl ? readTweetText(textEl) : '';
        if (reactMeta.bestText && reactMeta.bestText.length > extractedText.length) {
          extractedText = reactMeta.bestText;
        }
        if (!extractedText) {
          const articleTitleEl = article.querySelector('[data-testid="twitter-article-title"]');
          if (articleTitleEl) {
            extractedText = (articleTitleEl.innerText || '').trim();
          }
        }
        const text = extractedText || ${mediaOnlyFallback};
        const displayTime = timeEl ? timeEl.innerText.trim() : (statusLink ? statusLink.innerText.trim() : '');
        const datetime = timeEl ? (timeEl.getAttribute('datetime') || '') : '';

        // Quote detection
        let hasQuote = false;
        let quoteUrl = '';

        // 1. Nested article indicates a quote card
        if (article.querySelector('article')) {
          hasQuote = true;
        }

        // 2. Element with data-href or role="link" pointing to another status
        const quoteCardEl = article.querySelector('[data-href*="/status/"]');
        if (quoteCardEl) {
          hasQuote = true;
          const dh = quoteCardEl.getAttribute('data-href') || '';
          if (dh) quoteUrl = dh.startsWith('http') ? dh : ('https://x.com' + dh);
        }

        // 3. Status links in href or data-href (with properly escaped template regex)
        const allStatusLinks = Array.from(article.querySelectorAll('a[href*="/status/"], [data-href*="/status/"]'));

        for (const link of allStatusLinks) {
          const href = link.getAttribute('data-href') || link.getAttribute('href') || '';
          const m = href.match(/\\/status\\/(\\d+)/);
          if (m && m[1] && m[1] !== mainStatusId) {
            hasQuote = true;
            if (!quoteUrl) {
              quoteUrl = href.startsWith('http') ? href : ('https://x.com' + href);
            }
            break;
          }
        }

        // 4. Other known quote card markers
        if (!hasQuote) {
          if (article.querySelector('[data-testid="quoteTweet"]') ||
              article.querySelector('[role="link"] [data-testid="User-Name"]') ||
              article.querySelectorAll('time').length > 1 ||
              article.querySelectorAll('[data-testid="tweetText"]').length > 1) {
            hasQuote = true;
          }
        }

        // Truncated detection on Twitter web
        let isTruncated = false;
        if (!reactMeta.noteTweetText && !reactMeta.hasFullArticleBody) {
          if (article.querySelector('[data-testid="tweet-text-show-more-link"]') ||
              (textEl && (textEl.innerText.includes('Show more') || textEl.innerText.includes('显示更多')))) {
            isTruncated = true;
          }
        }

        // Member-only / subscriber-only detection via structural DOM attributes & React Fiber props
        let isMemberOnly = Boolean(reactMeta.isMemberOnly);
        if (!isMemberOnly) {
          const memberLink = article.querySelector(
            'a[href*="/superfollows"], a[href*="/super_follows"], a[href*="/creator-subscriptions"], a[href*="/creator_subscriptions"], [data-testid="superFollowsBadge"]'
          );
          if (memberLink && memberLink.closest('article') === article) {
            isMemberOnly = true;
          }
        }

        // Extract post media images (photos & video thumbnails) outside any quoted tweet card
        const nestedArticle = article.querySelector('article');
        const quoteTweetEl = article.querySelector('[data-testid="quoteTweet"]');
        const roleLinkQuotes = Array.from(article.querySelectorAll('[role="link"]')).filter(
          rl => rl.querySelector('[data-testid="User-Name"]') || rl.querySelector('time')
        );
        const isOutsideQuote = (node) => {
          if (!node) return false;
          if (nestedArticle && nestedArticle.contains(node)) return false;
          if (quoteTweetEl && quoteTweetEl.contains(node)) return false;
          if (quoteCardEl && quoteCardEl.contains(node)) return false;
          for (const rl of roleLinkQuotes) {
            if (rl.contains(node)) return false;
          }
          return true;
        };

        const images = [];
        const mediaImgs = Array.from(
          article.querySelectorAll(
            '[data-testid="tweetPhoto"] img, [data-testid="card.wrapper"] img, img[src*="pbs.twimg.com/media/"], img[src*="pbs.twimg.com/tweet_video_thumb/"], img[src*="pbs.twimg.com/ext_tw_video_thumb/"], img[src*="pbs.twimg.com/amplify_video_thumb/"]'
          )
        ).filter(isOutsideQuote);
        for (const img of mediaImgs) {
          const src = img.src || '';
          if (!src || src.startsWith('data:') || src.endsWith('.svg')) continue;
          if (src.includes('profile_images') || src.includes('default_profile') || src.includes('/emoji/')) continue;
          if (img.closest('[data-testid="Tweet-User-Avatar"]') || img.closest('[data-testid="User-Name"]')) continue;
          if (!images.includes(src)) {
            images.push(src);
          }
        }

        const videos = Array.from(article.querySelectorAll('video')).filter(isOutsideQuote);
        for (const v of videos) {
          if (v.poster && !images.includes(v.poster)) {
            images.push(v.poster);
          }
        }

        for (let i = 0; i < reactMeta.images.length; i++) {
          const rImg = reactMeta.images[i];
          if (rImg && !images.includes(rImg)) {
            images.push(rImg);
          }
        }

        const isArticle =
          Boolean(reactMeta.isArticle) ||
          Boolean(article.querySelector('[data-testid="twitter-article-title"], a[href*="/articles/"]'));

        items.push({
          url: postUrl ? ('https://x.com' + postUrl) : '',
          text: text,
          time: displayTime || datetime,
          datetime: datetime,
          displayName: displayName,
          userHandle: userHandle,
          isPinned: isPinned,
          isRetweet: isRetweet,
          hasQuote: hasQuote,
          quoteUrl: quoteUrl,
          isTruncated: isTruncated,
          isMemberOnly: isMemberOnly,
          isArticle: isArticle,
          hasFullArticleBody: Boolean(reactMeta.hasFullArticleBody),
          articleBlocks: Array.isArray(reactMeta.articleBlocks) && reactMeta.articleBlocks.length > 0
            ? reactMeta.articleBlocks
            : undefined,
          images: images
        });
      }

      return { success: true, items: items, avatarUrl: avatarUrl };
    } catch (e) {
      return { error: e.message };
    }
  })()
  `;
}

async function fetchTwitterSlot(
  slotIndex,
  { isBackground = false, prefetchedMeta = null } = {},
  { slots, bgWebviewsContainer }
) {
  const slot = slots[slotIndex];
  if (!slot || slot.isFetching) return { ok: false };

  const rawHandle = slot.handleInput.value.trim();
  const handle = normalizeTwitterHandle(rawHandle);

  if (!handle) {
    if (!isBackground) {
      showSlotError(slot, t('scraper.emptyInputError'));
      if (slot.authorHeader) slot.authorHeader.style.display = 'none';
      if (slot.inputWrapper) slot.inputWrapper.style.display = 'flex';
      slot.handleInput.focus();
    }
    return { ok: false };
  }

  saveHandles(slots);

  // If the slot was switched to a different handle, archive previous handle's posts
  // and immediately restore any previously scraped posts for the new handle.
  const prevMonitored = normalizeTwitterHandle(slot.monitoredHandle || '').toLowerCase();
  const isSameHandle = prevMonitored === handle.toLowerCase();
  if (!isSameHandle) {
    archiveSlotScrapedData(slot);
    const restored = restoreSlotFromTargetCache(slot, handle, slots);
    if (!restored) {
      resetSlotReadTracking(slot);
      slot.loadedPosts = [];
      slot.monitoredHandle = handle;
      updateSlotAvatar(slot, null);
    }
  } else if (!Array.isArray(slot.loadedPosts) || slot.loadedPosts.length === 0) {
    restoreSlotFromTargetCache(slot, handle, slots);
  }

  // Check if we already have existing posts for this exact handle
  const hasExisting = (
    normalizeTwitterHandle(slot.monitoredHandle || '').toLowerCase() === handle.toLowerCase() &&
    Array.isArray(slot.loadedPosts) &&
    slot.loadedPosts.length > 0
  );
  const existingPosts = hasExisting ? slot.loadedPosts : [];
  ensureSlotReadTracking(slot);
  hydrateSlotTargetTracking(slot, handle, SOURCE_TWITTER);
  if (hasExisting) {
    recordSlotReadPosts(slot, existingPosts);
  }
  const existingKeys = new Set([
    ...existingPosts.map(p => getPostKey(p)),
    ...(slot.knownKeys || []),
    ...(slot.readKeys || []),
    ...(slot.deletedKeys || [])
  ]);

  // Skip fetching altogether when the network is disconnected
  if (!(await canReachHost('x.com'))) {
    if (!isBackground) {
      if (!hasExisting) {
        showSlotError(slot, t('scraper.offlineError'));
      }
      showToast(t('scraper.offlinePausedToast'), 'warning', 2500);
    }
    return { ok: false, offline: true };
  }

  slot.isFetching = true;
  if (slot.card) slot.card.classList.add('is-fetching');

  // Whenever existing posts are present, keep them visible on screen while fetching
  if (!hasExisting) {
    showSlotLoading(slot, t('scraper.fetchingHandle', { handle }));
  }

  let latestAvatarUrl = (prefetchedMeta && prefetchedMeta.avatarUrl) ? prefetchedMeta.avatarUrl : '';
  if (latestAvatarUrl) {
    updateSlotAvatar(slot, latestAvatarUrl);
  }

  const targetUrl = `https://x.com/${handle}`;

  // Identify newest non-pinned post key as our timeline boundary (last element in ascending sort)
  const existingNonPinned = existingPosts.filter(p => !p.isPinned);
  const boundaryPost = existingNonPinned.length > 0 ? existingNonPinned[existingNonPinned.length - 1] : null;
  const boundaryKey = boundaryPost ? getPostKey(boundaryPost) : null;

  let slotOffline = false;
  try {
    const bgWebview = getOrCreateSlotWebview(slotIndex, bgWebviewsContainer, slots);
    await waitForWebviewReady(bgWebview);
    const loadRes = await loadWebviewTarget(bgWebview, targetUrl);
    if (loadRes && loadRes.offline) {
      slotOffline = true;
      if (!isBackground && !hasExisting) {
        showSlotError(slot, t('scraper.offlineError'));
      }
      return { ok: false, offline: true };
    }

    // Ensure the background webview starts at the very top of the profile timeline
    // so Chromium scroll restoration never hides new top posts above the fold.
    await executeWebviewScript(
      bgWebview,
      "try { if ('scrollRestoration' in history) history.scrollRestoration = 'manual'; window.scrollTo(0, 0); } catch (e) {}",
      3000
    );

    // Brief grace period for Twitter SPA hydration
    await sleep(450);

    const INITIAL_TARGET_COUNT = 5;
    const collectedNewPosts = [];
    const collectedByKey = new Map();
    const seenInThisRun = new Set();
    const backfilledByKey = new Map();
    const maxAttempts = hasExisting ? 15 : 35;
    let attempts = 0;
    let consecutiveEmptyScrolls = 0;
    let reachedBoundary = false;

    while (attempts < maxAttempts) {
      if (!isNetworkOnline()) {
        slotOffline = true;
        break;
      }
      attempts++;

      // Guard: do not execute script if webview is currently navigating
      if (typeof bgWebview.isLoading === 'function' && bgWebview.isLoading()) {
        await sleep(350);
        continue;
      }

      await sleep(randomBetween(450, 750));

      try {
        const extractionScript = buildExtractionScript(handle);
        const result = await executeWebviewScript(bgWebview, extractionScript, 8000);

        if (!result) {
          consecutiveEmptyScrolls++;
          if (consecutiveEmptyScrolls >= 5) {
            break;
          }
          continue;
        }

        if (result && result.error) {
          if (result.loginRedirect) {
            markPlatformLoginExpired('twitter', { force: hasExisting });
            updateSlotExpiredUI(slot);
          }
          if (!hasExisting) {
            showSlotError(slot, result.error);
          } else if (!isBackground) {
            showToast(`@${handle}: ${result.error}`, 'warning', 3000);
          } else {
            console.warn(`[Background Fetch] Error for @${handle}:`, result.error);
          }
          return { ok: false, notLoggedIn: Boolean(result.loginRedirect) };
        }

        if (result && result.avatarUrl) {
          const isHighRes = result.avatarUrl.includes('_400x400');
          if (!latestAvatarUrl || (isHighRes && !latestAvatarUrl.includes('_400x400'))) {
            latestAvatarUrl = result.avatarUrl;
            updateSlotAvatar(slot, latestAvatarUrl);
          }
        }

        if (result && result.success && Array.isArray(result.items)) {
          let foundNewOnThisScroll = 0;
          const activeKeywords = getFilterKeywords();

          for (const item of result.items) {
            const key = getPostKey(item);
            if (!key) continue;

            if (existingKeys.has(key) && !(slot.deletedKeys && slot.deletedKeys.has(key))) {
              backfilledByKey.set(key, item);
            }

            if (seenInThisRun.has(key)) {
              const prevCollected = collectedByKey.get(key);
              if (prevCollected) {
                if (
                  Array.isArray(item.images) &&
                  item.images.length > (Array.isArray(prevCollected.images) ? prevCollected.images.length : 0)
                ) {
                  prevCollected.images = item.images;
                }
                if (item.isMemberOnly && !prevCollected.isMemberOnly) {
                  prevCollected.isMemberOnly = true;
                }
                if (item.isArticle && !prevCollected.isArticle) {
                  prevCollected.isArticle = true;
                }
                if (item.hasFullArticleBody && !prevCollected.hasFullArticleBody) {
                  prevCollected.hasFullArticleBody = true;
                }
                if (
                  Array.isArray(item.articleBlocks) &&
                  item.articleBlocks.length >
                    (Array.isArray(prevCollected.articleBlocks) ? prevCollected.articleBlocks.length : 0)
                ) {
                  prevCollected.articleBlocks = item.articleBlocks;
                }
                if (item.hasQuote && !prevCollected.hasQuote) {
                  prevCollected.hasQuote = true;
                }
                if (item.quoteUrl && !prevCollected.quoteUrl) {
                  prevCollected.quoteUrl = item.quoteUrl;
                }
                if (
                  item.text &&
                  item.text !== t('scraper.mediaOnlyFallback') &&
                  (!prevCollected.text ||
                    prevCollected.text === t('scraper.mediaOnlyFallback') ||
                    item.text.length > prevCollected.text.length)
                ) {
                  prevCollected.text = item.text;
                }
              }
              continue;
            }
            seenInThisRun.add(key);

            // Boundary detection: if this normal post was already fetched before
            if (hasExisting && !item.isPinned && !item.isRetweet) {
              if ((boundaryKey && key === boundaryKey) || existingKeys.has(key)) {
                reachedBoundary = true;
                continue;
              }
            }

            if (slot.deletedKeys && slot.deletedKeys.has(key)) {
              if (slot.knownKeys) slot.knownKeys.add(key);
              continue;
            }

            if (doesPostMatchFilterKeywords(item, activeKeywords)) {
              if (slot.knownKeys) slot.knownKeys.add(key);
              continue;
            }

            if (!existingKeys.has(key)) {
              item.isUnread = hasExisting ? shouldMarkScrapedItemUnread(slot, item) : true;
              collectedNewPosts.push(item);
              collectedByKey.set(key, item);
              foundNewOnThisScroll++;
            }
          }

          if (reachedBoundary) {
            break;
          }

          if (!hasExisting && collectedNewPosts.length >= INITIAL_TARGET_COUNT) {
            break;
          }

          if (foundNewOnThisScroll > 0) {
            consecutiveEmptyScrolls = 0;
            if (!hasExisting) {
              slot.loadingText.innerText = t('scraper.fetchedProgress', {
                count: collectedNewPosts.length,
                target: INITIAL_TARGET_COUNT
              });
            }
          } else {
            consecutiveEmptyScrolls++;
          }

          const scrollDistance = randomBetween(650, 1050);
          await executeWebviewScript(
            bgWebview,
            `window.scrollBy({ top: ${scrollDistance}, behavior: 'smooth' });`,
            3000
          );
          await sleep(randomBetween(300, 600));

          if (consecutiveEmptyScrolls >= 5) {
            break;
          }
        }
      } catch (e) {
        // Ignore temporary navigation re-evaluation errors
      }
    }

    if (slotOffline && collectedNewPosts.length === 0) {
      if (!isBackground && !hasExisting) {
        showSlotError(slot, t('scraper.offlineError'));
      }
      return { ok: false, offline: true };
    }

    // Ensure slot wasn't switched to a different target while the scrape was in flight
    const currentSlotHandle = normalizeTwitterHandle(
      slot.monitoredHandle || (slot.handleInput ? slot.handleInput.value.trim() : '')
    ).toLowerCase();
    if (currentSlotHandle && currentSlotHandle !== handle.toLowerCase()) {
      return { ok: false };
    }

    if (!latestAvatarUrl && handle) {
      latestAvatarUrl = (slot.avatarImg && slot.avatarImg.src) || `https://unavatar.io/x/${handle}`;
      updateSlotAvatar(slot, latestAvatarUrl);
    }

    slot.monitoredHandle = handle;
    slot.lastFetchedAt = Date.now();
    saveLastFetchTime(slot.lastFetchedAt);
    saveLastFetchTimeTwitter(slot.lastFetchedAt);
    updateSlotFetchTimeUI(slot, slot.lastFetchedAt);

    // Always read the live slot.loadedPosts right at merge time so any mark-as-read
    // or permanent-delete action performed by the user while the scrape was running is preserved.
    const activeKeywordsAtMerge = getFilterKeywords();
    const liveExistingPosts = filterDeletedPosts(
      filterPostsByKeywords(
        (hasExisting && Array.isArray(slot.loadedPosts))
          ? slot.loadedPosts
          : existingPosts,
        activeKeywordsAtMerge
      ),
      slot.deletedKeys,
      SOURCE_TWITTER
    );
    const filteredNewPosts = filterDeletedPosts(
      filterPostsByKeywords(collectedNewPosts, activeKeywordsAtMerge),
      slot.deletedKeys,
      SOURCE_TWITTER
    );
    let backfillChanged = false;
    if (liveExistingPosts.length > 0) {
      liveExistingPosts.forEach(m => {
        const fresh = backfilledByKey.get(getPostKey(m));
        if (fresh) {
          if (
            Array.isArray(fresh.images) &&
            fresh.images.length > (Array.isArray(m.images) ? m.images.length : 0)
          ) {
            m.images = fresh.images;
            backfillChanged = true;
          }
          if (fresh.isMemberOnly && !m.isMemberOnly) {
            m.isMemberOnly = true;
            backfillChanged = true;
          }
          if (fresh.isArticle && !m.isArticle) {
            m.isArticle = true;
            backfillChanged = true;
          }
          if (fresh.hasFullArticleBody && !m.hasFullArticleBody) {
            m.hasFullArticleBody = true;
            backfillChanged = true;
          }
          if (
            Array.isArray(fresh.articleBlocks) &&
            fresh.articleBlocks.length > (Array.isArray(m.articleBlocks) ? m.articleBlocks.length : 0)
          ) {
            m.articleBlocks = fresh.articleBlocks;
            backfillChanged = true;
          }
          if (
            fresh.text &&
            fresh.text !== t('scraper.mediaOnlyFallback') &&
            (!m.text || m.text === t('scraper.mediaOnlyFallback') || fresh.text.length > m.text.length)
          ) {
            m.text = fresh.text;
            backfillChanged = true;
          }
        }
        if (!Array.isArray(m.images)) {
          m.images = [];
        }
      });
      recordSlotReadPosts(slot, liveExistingPosts);
    }

    if (hasExisting) {
      if (filteredNewPosts.length === 0) {
        if (!isBackground) {
          showToast(t('scraper.upToDateToast', { handle }), 'info', 2000);
        }
        if (!backfillChanged && slot.postsList && slot.postsList.children.length > 0 && liveExistingPosts.length > 0) {
          persistSlot(slot, {
            handle,
            displayName: slot.authorName ? slot.authorName.innerText : '',
            userHandle: slot.authorHandle ? slot.authorHandle.innerText : '',
            posts: liveExistingPosts,
            avatarUrl: latestAvatarUrl || (slot.avatarImg && slot.avatarImg.src) || ''
          }, slots);
        } else {
          const sortedExisting = processAndSortPosts(liveExistingPosts);
          recordSlotReadPosts(slot, sortedExisting);
          renderSlotPosts(slot, sortedExisting, handle, latestAvatarUrl, slots);
        }
      } else {
        filteredNewPosts.forEach(item => {
          if (!shouldMarkScrapedItemUnread(slot, item)) {
            item.isUnread = false;
          }
        });
        const unreadNewPosts = filteredNewPosts.filter(p => p.isUnread);
        const merged = [...liveExistingPosts, ...filteredNewPosts];
        const sorted = processAndSortPosts(merged);
        recordSlotReadPosts(slot, sorted);
        renderSlotPosts(slot, sorted, handle, latestAvatarUrl, slots);
        if (unreadNewPosts.length > 0) {
          showToast(t('scraper.newPostsToast', { handle, count: unreadNewPosts.length }), 'success', 2500);
          notifySlotNewMessages(slot, unreadNewPosts);
        } else if (!isBackground) {
          showToast(t('scraper.upToDateToast', { handle }), 'info', 2000);
        }
      }
    } else {
      if (filteredNewPosts.length > 0 || seenInThisRun.size > 0) {
        const sorted = processAndSortPosts(filteredNewPosts);
        recordSlotReadPosts(slot, sorted);
        renderSlotPosts(slot, sorted, handle, latestAvatarUrl, slots);
      } else {
        showSlotError(slot, t('scraper.fetchTimeoutError'));
      }
    }
  } catch (err) {
    if (!hasExisting) {
      showSlotError(slot, t('scraper.exceptionError', { message: err.message }));
    } else if (!isBackground) {
      showToast(t('scraper.exceptionToast', { handle, message: err.message }), 'warning', 3000);
    } else {
      console.warn(`[Background Fetch] Exception for @${handle}:`, err);
    }
  } finally {
    slot.isFetching = false;
    if (slot.card) slot.card.classList.remove('is-fetching');
    updateSlotFetchTimeUI(slot, slot.lastFetchedAt);
  }
  return { ok: !slotOffline, offline: slotOffline };
}

/**
 * Entry point for every slot refresh: picks the backend that matches whatever
 * the card is pointed at. When the user enters a bare handle without an explicit
 * platform prefix/URL, searches both Twitter/X and Threads first:
 * - If found on both platforms, pops up a compact dropdown next to the input box.
 * - If found on only one platform, automatically selects that platform and starts scraping.
 */
async function fetchSlot(slotIndex, options = {}, context) {
  const slot = context.slots[slotIndex];
  if (!slot) return;

  const raw = slot.handleInput ? slot.handleInput.value.trim() : '';
  const cleanBare = isAmbiguousBareHandle(raw) ? raw.replace(/^@+/, '') : '';
  const alreadyLoadedSameHandle =
    Array.isArray(slot.loadedPosts) &&
    slot.loadedPosts.length > 0 &&
    slot.monitoredHandle &&
    normalizeTwitterHandle(slot.monitoredHandle).toLowerCase() === cleanBare.toLowerCase();

  const shouldProbePlatforms =
    Boolean(cleanBare) &&
    !options.isBackground &&
    !options.skipPlatformProbe &&
    (Boolean(options.fromInputSubmit) || !alreadyLoadedSameHandle);

  if (shouldProbePlatforms) {
    closeSlotSourceDropdown(slot);
    if (!alreadyLoadedSameHandle) {
      showSlotLoading(slot, t('slot.searchingPlatforms', { handle: cleanBare }));
    }

    const probeRes = await probeHandlePlatforms(cleanBare);
    const currentRaw = slot.handleInput ? slot.handleInput.value.trim() : '';
    if (currentRaw !== raw) {
      return { ok: false };
    }

    const twExists = Boolean(probeRes && probeRes.twitter && probeRes.twitter.exists);
    const thExists = Boolean(probeRes && probeRes.threads && probeRes.threads.exists);

    if (twExists && thExists) {
      slot.loading.style.display = 'none';
      if (Array.isArray(slot.loadedPosts) && slot.loadedPosts.length > 0) {
        slot.postsList.style.display = 'flex';
      } else {
        slot.placeholder.style.display = 'flex';
      }
      showSlotSourceDropdown(slot, {
        handle: cleanBare,
        twitter: probeRes.twitter,
        threads: probeRes.threads,
        slots: context.slots,
        onSelect: (chosenSource) => {
          applyPlatformSelectionAndFetch(slot, chosenSource, probeRes, {
            slots: context.slots,
            onFetch: (idx, nextOpts) => fetchSlot(idx, { ...options, ...nextOpts }, context)
          });
        }
      });
      return { ok: true, awaitingSelection: true };
    }

    if (!twExists && thExists) {
      const thHandle = probeRes.threads.handle || cleanBare.toLowerCase();
      if (slot.handleInput) {
        slot.handleInput.value = formatThreadsSlotInput(thHandle);
        slot.handleInput.blur();
      }
      slot.source = SOURCE_THREADS;
      updateSlotSourceUI(slot);
      if (probeRes.threads.avatarUrl) {
        updateSlotAvatar(slot, probeRes.threads.avatarUrl);
      }
      saveHandles(context.slots);
      return fetchThreadsSlot(
        slotIndex,
        { ...options, skipPlatformProbe: true, prefetchedMeta: probeRes.threads },
        context
      );
    }

    if (twExists && !thExists) {
      const twHandle = probeRes.twitter.handle || cleanBare;
      if (slot.handleInput) {
        slot.handleInput.value = twHandle;
        slot.handleInput.blur();
      }
      slot.source = SOURCE_TWITTER;
      updateSlotSourceUI(slot);
      if (probeRes.twitter.avatarUrl) {
        updateSlotAvatar(slot, probeRes.twitter.avatarUrl);
      }
      saveHandles(context.slots);
      return fetchTwitterSlot(
        slotIndex,
        { ...options, skipPlatformProbe: true, prefetchedMeta: probeRes.twitter },
        context
      );
    }

    if (slot.handleInput) {
      slot.handleInput.blur();
    }
    if (!/^[A-Za-z0-9_]{1,15}$/.test(cleanBare)) {
      slot.handleInput.value = formatThreadsSlotInput(cleanBare);
      slot.source = SOURCE_THREADS;
      updateSlotSourceUI(slot);
      saveHandles(context.slots);
      return fetchThreadsSlot(slotIndex, { ...options, skipPlatformProbe: true }, context);
    }
    return fetchTwitterSlot(slotIndex, { ...options, skipPlatformProbe: true }, context);
  }

  closeSlotSourceDropdown(slot);
  const sourceType = detectSourceType(raw);
  if (sourceType === SOURCE_DISCORD) {
    return fetchDiscordSlot(slotIndex, options, context);
  }
  if (sourceType === SOURCE_THREADS) {
    return fetchThreadsSlot(slotIndex, options, context);
  }
  return fetchTwitterSlot(slotIndex, options, context);
}

let isTwitterBackgroundFetching = false;
let isDiscordBackgroundFetching = false;
let isThreadsBackgroundFetching = false;
let twitterFetchTimer = null;
let twitterFetchTimeout = null;
let discordFetchTimer = null;
let discordFetchTimeout = null;
let threadsFetchTimer = null;
let threadsFetchTimeout = null;
let activeBackgroundFetchContext = null;

async function runTwitterBackgroundFetch({ slots, bgWebviewsContainer, getActiveSlotCount }) {
  if (isTwitterBackgroundFetching) return;
  if (!(await canReachHost('x.com'))) return;
  isTwitterBackgroundFetching = true;

  let abortedOffline = false;
  let abortedAuth = false;
  try {
    const totalSlots = getActiveSlotCount ? getActiveSlotCount() : slots.length;
    for (let i = 0; i < totalSlots; i++) {
      if (!isNetworkOnline()) {
        abortedOffline = true;
        break;
      }
      const slot = slots[i];
      if (!slot || (slot.element && !slot.element.parentElement)) continue;
      const raw = slot.handleInput ? slot.handleInput.value.trim() : '';
      if (raw && detectSourceType(raw) === SOURCE_TWITTER && !slot.isFetching) {
        const res = await fetchTwitterSlot(i, { isBackground: true }, { slots, bgWebviewsContainer });
        if (res && res.offline) {
          abortedOffline = true;
          break;
        }
        if (res && res.notLoggedIn) {
          abortedAuth = true;
          break;
        }
        // Polite pause between sequential card crawls to avoid rapid bursts
        await sleep(1500);
      }
    }
  } catch (err) {
    console.error('[Twitter Background Fetch] Error during sequential crawl:', err);
  } finally {
    isTwitterBackgroundFetching = false;
    if (!abortedOffline && !abortedAuth && isNetworkOnline()) {
      saveLastFetchTimeTwitter(Date.now());
    }
  }
}

async function runDiscordBackgroundFetch({ slots, bgWebviewsContainer, getActiveSlotCount }) {
  if (isDiscordBackgroundFetching) return;
  if (!(await canReachHost('discord.com'))) return;
  isDiscordBackgroundFetching = true;

  let abortedOffline = false;
  let abortedAuth = false;
  try {
    const totalSlots = getActiveSlotCount ? getActiveSlotCount() : slots.length;
    for (let i = 0; i < totalSlots; i++) {
      if (!isNetworkOnline()) {
        abortedOffline = true;
        break;
      }
      const slot = slots[i];
      if (!slot || (slot.element && !slot.element.parentElement)) continue;
      const raw = slot.handleInput ? slot.handleInput.value.trim() : '';
      if (raw && detectSourceType(raw) === SOURCE_DISCORD && !slot.isFetching) {
        const res = await fetchDiscordSlot(i, { isBackground: true }, { slots, bgWebviewsContainer });
        if (res && res.offline) {
          abortedOffline = true;
          break;
        }
        if (res && res.notLoggedIn) {
          abortedAuth = true;
          break;
        }
        // Polite pause between sequential card crawls to avoid rapid bursts
        await sleep(1500);
      }
    }
  } catch (err) {
    console.error('[Discord Background Fetch] Error during sequential crawl:', err);
  } finally {
    isDiscordBackgroundFetching = false;
    if (!abortedOffline && !abortedAuth && isNetworkOnline()) {
      saveLastFetchTimeDiscord(Date.now());
    }
  }
}

async function runThreadsBackgroundFetch({ slots, bgWebviewsContainer, getActiveSlotCount }) {
  if (isThreadsBackgroundFetching) return;
  if (!(await canReachHost('www.threads.com'))) return;
  isThreadsBackgroundFetching = true;

  let abortedOffline = false;
  let abortedAuth = false;
  try {
    const totalSlots = getActiveSlotCount ? getActiveSlotCount() : slots.length;
    for (let i = 0; i < totalSlots; i++) {
      if (!isNetworkOnline()) {
        abortedOffline = true;
        break;
      }
      const slot = slots[i];
      if (!slot || (slot.element && !slot.element.parentElement)) continue;
      const raw = slot.handleInput ? slot.handleInput.value.trim() : '';
      if (raw && detectSourceType(raw) === SOURCE_THREADS && !slot.isFetching) {
        const res = await fetchThreadsSlot(i, { isBackground: true }, { slots, bgWebviewsContainer });
        if (res && res.offline) {
          abortedOffline = true;
          break;
        }
        if (res && res.notLoggedIn) {
          abortedAuth = true;
          break;
        }
        // Polite pause between sequential card crawls to avoid rapid bursts
        await sleep(1500);
      }
    }
  } catch (err) {
    console.error('[Threads Background Fetch] Error during sequential crawl:', err);
  } finally {
    isThreadsBackgroundFetching = false;
    if (!abortedOffline && !abortedAuth && isNetworkOnline()) {
      saveLastFetchTimeThreads(Date.now());
    }
  }
}

async function runBackgroundFetch(context) {
  const ctx = context || activeBackgroundFetchContext;
  if (!ctx) return;
  await Promise.all([
    runTwitterBackgroundFetch(ctx),
    runDiscordBackgroundFetch(ctx),
    runThreadsBackgroundFetch(ctx)
  ]);
}

function clearPeriodicBackgroundFetch() {
  if (twitterFetchTimer) {
    clearInterval(twitterFetchTimer);
    twitterFetchTimer = null;
  }
  if (twitterFetchTimeout) {
    clearTimeout(twitterFetchTimeout);
    twitterFetchTimeout = null;
  }
  if (discordFetchTimer) {
    clearInterval(discordFetchTimer);
    discordFetchTimer = null;
  }
  if (discordFetchTimeout) {
    clearTimeout(discordFetchTimeout);
    discordFetchTimeout = null;
  }
  if (threadsFetchTimer) {
    clearInterval(threadsFetchTimer);
    threadsFetchTimer = null;
  }
  if (threadsFetchTimeout) {
    clearTimeout(threadsFetchTimeout);
    threadsFetchTimeout = null;
  }
}

function startPeriodicBackgroundFetch(context) {
  if (context) {
    activeBackgroundFetchContext = context;
  } else {
    context = activeBackgroundFetchContext;
  }
  if (!context) return;

  clearPeriodicBackgroundFetch();

  const now = Date.now();

  // 1. Twitter Periodic Background Fetch
  const twitterMinutes = getTwitterIntervalMinutes();
  if (twitterMinutes > 0) {
    const twitterIntervalMs = Math.round(twitterMinutes * 60 * 1000);
    const lastTwitterRaw = getLastFetchTimeTwitter();
    const lastTwitterTime = lastTwitterRaw ? parseInt(lastTwitterRaw, 10) : 0;
    const elapsedTwitter = lastTwitterTime > 0 ? (now - lastTwitterTime) : Infinity;

    // If fetch is due (elapsed >= interval, or never fetched), trigger in 5s;
    // otherwise wait for the remainder of the interval.
    let delayUntilTwitter = 5000;
    if (elapsedTwitter < twitterIntervalMs) {
      delayUntilTwitter = Math.max(twitterIntervalMs - elapsedTwitter, 5000);
    }

    twitterFetchTimeout = setTimeout(() => {
      runTwitterBackgroundFetch(context);
      twitterFetchTimer = setInterval(() => {
        runTwitterBackgroundFetch(context);
      }, twitterIntervalMs);
    }, delayUntilTwitter);
  }

  // 2. Discord Periodic Background Fetch
  const discordMinutes = getDiscordIntervalMinutes();
  if (discordMinutes > 0) {
    const discordIntervalMs = Math.round(discordMinutes * 60 * 1000);
    const lastDiscordRaw = getLastFetchTimeDiscord();
    const lastDiscordTime = lastDiscordRaw ? parseInt(lastDiscordRaw, 10) : 0;
    const elapsedDiscord = lastDiscordTime > 0 ? (now - lastDiscordTime) : Infinity;

    // If fetch is due (elapsed >= interval, or never fetched), trigger in 5s;
    // otherwise wait for the remainder of the interval.
    let delayUntilDiscord = 5000;
    if (elapsedDiscord < discordIntervalMs) {
      delayUntilDiscord = Math.max(discordIntervalMs - elapsedDiscord, 5000);
    }

    discordFetchTimeout = setTimeout(() => {
      runDiscordBackgroundFetch(context);
      discordFetchTimer = setInterval(() => {
        runDiscordBackgroundFetch(context);
      }, discordIntervalMs);
    }, delayUntilDiscord);
  }

  // 3. Threads Periodic Background Fetch
  const threadsMinutes = getThreadsIntervalMinutes();
  if (threadsMinutes > 0) {
    const threadsIntervalMs = Math.round(threadsMinutes * 60 * 1000);
    const lastThreadsRaw = getLastFetchTimeThreads();
    const lastThreadsTime = lastThreadsRaw ? parseInt(lastThreadsRaw, 10) : 0;
    const elapsedThreads = lastThreadsTime > 0 ? (now - lastThreadsTime) : Infinity;

    let delayUntilThreads = 5000;
    if (elapsedThreads < threadsIntervalMs) {
      delayUntilThreads = Math.max(threadsIntervalMs - elapsedThreads, 5000);
    }

    threadsFetchTimeout = setTimeout(() => {
      runThreadsBackgroundFetch(context);
      threadsFetchTimer = setInterval(() => {
        runThreadsBackgroundFetch(context);
      }, threadsIntervalMs);
    }, delayUntilThreads);
  }
}

module.exports = {
  buildExtractionScript,
  fetchSlot,
  fetchTwitterSlot,
  fetchThreadsSlot,
  runBackgroundFetch,
  runTwitterBackgroundFetch,
  runDiscordBackgroundFetch,
  runThreadsBackgroundFetch,
  startPeriodicBackgroundFetch,
  clearPeriodicBackgroundFetch
};
