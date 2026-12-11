const { ipcRenderer } = require('electron');
const { MAX_SLOTS, DEFAULT_SLOT_MUTED } = require('./src/core/constants');
const {
  getStoredPreset,
  saveStoredPreset,
  getStoredTheme,
  resolveEffectiveTheme,
  getEffectiveTheme,
  saveModeAppearanceColors,
  saveGridLayout,
  saveRawGridLayout,
  saveHandlesArray,
  saveMutedSlotsArray,
  saveTwitterIntervalMinutes,
  saveThreadsIntervalMinutes,
  saveDiscordIntervalMinutes,
  saveShowMemberOnlyPosts,
  saveFilterKeywords,
  saveDiscordSoundEnabled,
  saveAppBadgeEnabled,
  getLayoutUndoShortcut,
  saveLayoutUndoShortcut,
  getLayoutRedoShortcut,
  saveLayoutRedoShortcut,
  syncLayoutShortcutsToMain,
  saveAutoCheckUpdates,
  saveHeaderBgColor,
  saveChatBgColor,
  saveBubbleBgColor,
  saveTickerFgColor,
  saveTickerBgColor,
  getTickerFgColor,
  getTickerBgColor,
  getLanguage,
  saveLanguage,
  getTargetCacheEntry,
  saveTargetCacheEntry,
  deleteTargetPosts,
  buildProfileData
} = require('./src/core/storage');
const {
  initTheme,
  applyTheme,
  applyModeAppearance,
  syncNativeThemePreference,
  applyHeaderColor,
  applyChatBgColor,
  applyBubbleColor
} = require('./src/ui/theme');
const { initAuth, refreshAuthLocaleUI, syncAuthStateFromCache } = require('./src/ui/auth');
const { initBackgroundWebviews } = require('./src/data/webview');
const {
  initSlotsRegistry,
  loadSlotCache,
  closeAllSizeMenus,
  updateSlotSizeUI,
  updateSlotMuteUI,
  updateAllSlotsExpiredUI,
  markAllPostsAsRead,
  refreshSlotsContent,
  localizeSlotsUI,
  archiveSlotScrapedData,
  resetSlotForNewTarget
} = require('./src/ui/slot');
const {
  calculateCellHeight,
  parsePreset,
  captureGridSnapshot,
  createLayoutHistory,
  disableGridDomSorting,
  createHorizontalSwapEngineClass,
  configureGridEmptySlots,
  syncGridSlotsState,
  addSlotToGrid,
  removeSlotFromGrid,
  applyGridLayout,
  requestSlotResize,
  initColumnHoverEffect
} = require('./src/ui/grid');
const {
  fetchSlot,
  runBackgroundFetch,
  runTwitterBackgroundFetch,
  runThreadsBackgroundFetch,
  runDiscordBackgroundFetch,
  startPeriodicBackgroundFetch
} = require('./src/data/scraper');
const { initPostPopup, isPostPopupOpen } = require('./src/ui/popup');
const {
  initSettings,
  isSettingsModalOpen,
  loadCurrentSettings,
  getFormSettingsOverrides,
  refreshTickerStatsLabel,
  refreshUpdateStatusUI,
  refreshShortcutsLocaleUI,
  startAutoUpdateCheck
} = require('./src/ui/settings');
const {
  DEFAULT_UNDO_SHORTCUT,
  DEFAULT_REDO_SHORTCUT,
  normalizeShortcut,
  areShortcutsEquivalent,
  matchesShortcut,
  isNativeEditRedoEvent
} = require('./src/core/shortcuts');
const { applyDiscordSoundSetting } = require('./src/data/discord');
const { initNotifications } = require('./src/ui/notification');
const { initTickers, applyTickerColors } = require('./src/core/ticker');
const { getCanonicalTargetKey } = require('./src/core/source');
const { showToast } = require('./src/core/utils');
const { t, applyPageLocalization } = require('./src/core/i18n');
const {
  mountMantineShell,
  syncMantineGridPreset,
  closeMantineLayoutPicker
} = require('./src/ui/dist/mantine-shell');
const {
  initOnboarding,
  refreshOnboardingLocaleUI
} = require('./src/ui/onboarding');

// Sync stored/default theme preference ('light' on first launch) before mounting Mantine outer shell
const initialThemePref = getStoredTheme();
const initialNativeState = syncNativeThemePreference(initialThemePref, { persist: false });
const initialEffectiveTheme = resolveEffectiveTheme(initialThemePref, {
  systemIsDark:
    initialNativeState &&
    initialNativeState.themeSource === 'system' &&
    typeof initialNativeState.shouldUseDarkColors === 'boolean'
      ? initialNativeState.shouldUseDarkColors
      : undefined
});
document.documentElement.setAttribute('data-theme', initialEffectiveTheme);
document.documentElement.setAttribute('data-theme-preference', initialThemePref);
document.documentElement.setAttribute('data-mantine-color-scheme', initialEffectiveTheme);

// Mount React + Mantine outer shell synchronously before binding global UI elements
mountMantineShell();

// UI Elements - Global
const btnThemeToggle = document.getElementById('btn-theme-toggle');
const btnMarkAllRead = document.getElementById('btn-mark-all-read');
const gridContainer = document.getElementById('grid-stack-container');
const bgWebviewsContainer = document.getElementById('bg-webviews-container');

let grid = null;
let currentRows = 2;
let currentCols = 2;
let slots = [];
const layoutHistory = createLayoutHistory();

function recordCurrentGridLayout() {
  if (!grid) return false;
  return layoutHistory.commit(captureGridSnapshot(grid, currentRows, currentCols));
}

function isEditableElement(el) {
  if (!el || typeof el !== 'object') return false;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (el.type || 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file'].includes(type);
  }
  return Boolean(el.isContentEditable);
}

function applyHistorySnapshot(snapshot) {
  if (!snapshot || !grid) return false;
  layoutHistory.setRestoring(true);
  try {
    const { rows, cols } = parsePreset(snapshot.preset);
    const normalizedPreset = `${rows}x${cols}`;
    currentRows = rows;
    currentCols = cols;
    saveStoredPreset(normalizedPreset);
    syncMantineGridPreset(normalizedPreset);
    saveRawGridLayout(snapshot.items);
    applyGridLayout({
      grid,
      gridContainer,
      slots,
      rows,
      cols,
      resetPositions: false,
      explicitLayout: snapshot.items,
      maxSlots: MAX_SLOTS
    });
  } finally {
    layoutHistory.setRestoring(false);
  }
  return true;
}

function triggerLayoutHistoryStep(direction, { fromMainIpc = false, isNativeEdit = false } = {}) {
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  if (isEditableElement(activeEl)) {
    if (fromMainIpc && isNativeEdit && ipcRenderer) {
      ipcRenderer.send(direction === 'redo' ? 'edit-redo' : 'edit-undo');
    }
    return false;
  }
  if (isSettingsModalOpen() || isPostPopupOpen()) {
    return false;
  }
  if (!grid || layoutHistory.isInteracting()) {
    return false;
  }

  const snapshot = direction === 'redo' ? layoutHistory.redo() : layoutHistory.undo();
  if (!snapshot) return false;

  applyHistorySnapshot(snapshot);
  return true;
}

function refreshLocalizedAppUI(lang) {
  applyPageLocalization(lang);
  applyTheme(getStoredTheme(), btnThemeToggle);
  refreshAuthLocaleUI();
  refreshTickerStatsLabel();
  refreshUpdateStatusUI();
  refreshShortcutsLocaleUI();
  localizeSlotsUI(slots);
  refreshSlotsContent(slots);
  if (grid) {
    syncGridSlotsState(grid, slots, { rows: currentRows, cols: currentCols });
  }
  refreshOnboardingLocaleUI();
}

function handleFetchSlot(slotIndex, extraOptions = {}) {
  fetchSlot(slotIndex, { isBackground: false, ...extraOptions }, { slots, bgWebviewsContainer });
}

function handleSlotResize(slot, targetW, targetH) {
  requestSlotResize({
    grid,
    slot,
    targetW,
    targetH,
    currentRows,
    currentCols,
    slots
  });
  recordCurrentGridLayout();
}

function handleSlotClose(slot) {
  const removed = removeSlotFromGrid({
    grid,
    slot,
    slots,
    rows: currentRows,
    cols: currentCols
  });
  if (removed) {
    recordCurrentGridLayout();
  }
}

function handleAddSlotAt(region) {
  if (!region || !grid) return;
  const added = addSlotToGrid({
    grid,
    gridContainer,
    slots,
    x: region.x,
    y: region.y,
    rows: currentRows,
    cols: currentCols,
    focusInput: true
  });
  if (added) {
    recordCurrentGridLayout();
  }
}

function getAttachedSlots() {
  return slots.filter(s => s && s.element && s.element.parentElement);
}

function getGridDimensions() {
  return { rows: currentRows, cols: currentCols };
}

function getActiveSlotCount() {
  return currentRows * currentCols;
}

async function handleExportProfile(settingsOverrides = null) {
  try {
    slots.forEach(s => archiveSlotScrapedData(s));
    const overrides =
      settingsOverrides && typeof settingsOverrides === 'object'
        ? settingsOverrides
        : getFormSettingsOverrides();
    const profileData = buildProfileData({
      slots,
      grid,
      settingsOverrides: overrides
    });
    const res = await ipcRenderer.invoke('export-profile', { profileData });
    if (!res || res.canceled) return;
    if (res.ok) {
      const count = Array.isArray(profileData.following) ? profileData.following.length : 0;
      showToast(t('profile.exportSuccess', { count }), 'success', 3000);
    } else {
      showToast(
        t('profile.exportError', { error: res.error || t('profile.unknownError') }),
        'error',
        3000
      );
    }
  } catch (err) {
    showToast(t('profile.exportError', { error: err.message || err }), 'error', 3000);
  }
}

async function handleImportProfile() {
  try {
    const res = await ipcRenderer.invoke('import-profile');
    if (!res || res.canceled) return;
    if (!res.ok || !res.profileData || typeof res.profileData !== 'object') {
      showToast(
        t('profile.importError', { error: (res && res.error) || t('profile.invalidFormat') }),
        'error',
        3000
      );
      return;
    }

    const data = res.profileData;
    const settings =
      data.settings && typeof data.settings === 'object' ? data.settings : data;

    // 1. Archive all current slots' scraped data so switching profile never loses anything
    slots.forEach(s => archiveSlotScrapedData(s));

    // 2. Apply settings
    if (settings.language === 'en' || settings.language === 'zh') {
      saveLanguage(settings.language);
      if (ipcRenderer) {
        ipcRenderer.send('set-language', settings.language);
      }
      refreshLocalizedAppUI(settings.language);
    }
    if (
      settings.theme === 'dark' ||
      settings.theme === 'light' ||
      settings.theme === 'system'
    ) {
      applyTheme(settings.theme, btnThemeToggle);
    }
    if (typeof settings.twitterIntervalMinutes === 'number' && settings.twitterIntervalMinutes > 0) {
      saveTwitterIntervalMinutes(settings.twitterIntervalMinutes);
    }
    if (typeof settings.threadsIntervalMinutes === 'number' && settings.threadsIntervalMinutes > 0) {
      saveThreadsIntervalMinutes(settings.threadsIntervalMinutes);
    }
    if (typeof settings.discordIntervalMinutes === 'number' && settings.discordIntervalMinutes > 0) {
      saveDiscordIntervalMinutes(settings.discordIntervalMinutes);
    }
    if (typeof settings.showMemberOnlyPosts === 'boolean') {
      saveShowMemberOnlyPosts(settings.showMemberOnlyPosts);
    } else if (typeof settings.showMemberOnlyTweets === 'boolean') {
      saveShowMemberOnlyPosts(settings.showMemberOnlyTweets);
    }
    if (settings.filterKeywords !== undefined) {
      saveFilterKeywords(settings.filterKeywords);
    }
    if (typeof settings.discordSoundEnabled === 'boolean') {
      saveDiscordSoundEnabled(settings.discordSoundEnabled);
    }
    if (typeof settings.appBadgeEnabled === 'boolean') {
      saveAppBadgeEnabled(settings.appBadgeEnabled);
    }
    const nextUndoShortcut =
      typeof settings.layoutUndoShortcut === 'string' && settings.layoutUndoShortcut.trim()
        ? normalizeShortcut(settings.layoutUndoShortcut, getLayoutUndoShortcut())
        : null;
    const nextRedoShortcut =
      typeof settings.layoutRedoShortcut === 'string' && settings.layoutRedoShortcut.trim()
        ? normalizeShortcut(settings.layoutRedoShortcut, getLayoutRedoShortcut())
        : null;
    if (nextUndoShortcut || nextRedoShortcut) {
      const resolvedUndo = nextUndoShortcut || getLayoutUndoShortcut();
      const resolvedRedo = nextRedoShortcut || getLayoutRedoShortcut();
      if (!areShortcutsEquivalent(resolvedUndo, resolvedRedo)) {
        if (nextUndoShortcut) saveLayoutUndoShortcut(resolvedUndo);
        if (nextRedoShortcut) saveLayoutRedoShortcut(resolvedRedo);
      } else {
        saveLayoutUndoShortcut(DEFAULT_UNDO_SHORTCUT);
        saveLayoutRedoShortcut(DEFAULT_REDO_SHORTCUT);
      }
    }
    if (typeof settings.autoCheckUpdates === 'boolean') {
      saveAutoCheckUpdates(settings.autoCheckUpdates);
    }
    if (settings.appearance && typeof settings.appearance === 'object') {
      if (settings.appearance.light && typeof settings.appearance.light === 'object') {
        saveModeAppearanceColors(settings.appearance.light, 'light');
      }
      if (settings.appearance.dark && typeof settings.appearance.dark === 'object') {
        saveModeAppearanceColors(settings.appearance.dark, 'dark');
      }
      applyModeAppearance(getEffectiveTheme());
    } else {
      const activeMode = getEffectiveTheme();
      if (typeof settings.headerBgColor === 'string' && settings.headerBgColor.trim()) {
        saveHeaderBgColor(settings.headerBgColor.trim(), activeMode);
      }
      if (typeof settings.chatBgColor === 'string' && settings.chatBgColor.trim()) {
        saveChatBgColor(settings.chatBgColor.trim(), activeMode);
      }
      if (typeof settings.bubbleBgColor === 'string' && settings.bubbleBgColor.trim()) {
        saveBubbleBgColor(settings.bubbleBgColor.trim(), activeMode);
      }
      applyModeAppearance(activeMode);
    }
    // (legacy profiles may contain `tickerHighlightEnabled`; highlighting is always on now, so it is ignored)
    if (typeof settings.tickerFgColor === 'string' && settings.tickerFgColor.trim()) {
      saveTickerFgColor(settings.tickerFgColor.trim());
    }
    if (typeof settings.tickerBgColor === 'string' && settings.tickerBgColor.trim()) {
      saveTickerBgColor(settings.tickerBgColor.trim());
    }
    applyTickerColors(getTickerFgColor(), getTickerBgColor());

    // 3. Extract followed accounts & per-slot mute state
    const nextHandles = new Array(MAX_SLOTS).fill('');
    const nextMuted = new Array(MAX_SLOTS).fill(DEFAULT_SLOT_MUTED);
    let hasImportedHandles = false;

    if (Array.isArray(settings.mutedSlots)) {
      for (let i = 0; i < MAX_SLOTS; i++) {
        if (typeof settings.mutedSlots[i] === 'boolean') {
          nextMuted[i] = settings.mutedSlots[i];
        }
      }
    }

    if (Array.isArray(data.handles)) {
      hasImportedHandles = true;
      for (let i = 0; i < Math.min(MAX_SLOTS, data.handles.length); i++) {
        nextHandles[i] = String(data.handles[i] || '').trim();
      }
    }

    const slotEntries = Array.isArray(data.slots)
      ? data.slots
      : Array.isArray(data.following)
        ? data.following
        : null;

    if (Array.isArray(slotEntries)) {
      hasImportedHandles = true;
      slotEntries.forEach((item, idx) => {
        if (!item) return;
        if (typeof item === 'string') {
          if (idx < MAX_SLOTS && !nextHandles[idx]) {
            nextHandles[idx] = item.trim();
          }
          return;
        }
        const targetIdx =
          Number.isInteger(item.slotIndex) && item.slotIndex >= 0 && item.slotIndex < MAX_SLOTS
            ? item.slotIndex
            : idx < MAX_SLOTS
              ? idx
              : -1;
        if (targetIdx >= 0) {
          const rawVal = String(item.input || item.handle || '').trim();
          if (rawVal || !Array.isArray(data.handles)) {
            nextHandles[targetIdx] = rawVal;
          }
          if (typeof item.isMuted === 'boolean' && !Array.isArray(settings.mutedSlots)) {
            nextMuted[targetIdx] = item.isMuted;
          }
          if (rawVal && Array.isArray(item.deletedKeys) && item.deletedKeys.length > 0) {
            deleteTargetPosts(rawVal, item.source, item.deletedKeys);
          }
          if (rawVal && (Array.isArray(item.pinnedKeys) || Array.isArray(item.pinnedPosts))) {
            const existingTarget = getTargetCacheEntry(rawVal, item.source) || {};
            const basePosts = Array.isArray(existingTarget.posts) && existingTarget.posts.length > 0
              ? existingTarget.posts
              : (Array.isArray(item.pinnedPosts) ? item.pinnedPosts : []);
            const mergedDeletedKeys = Array.from(new Set([
              ...(Array.isArray(existingTarget.deletedKeys) ? existingTarget.deletedKeys : []),
              ...(Array.isArray(item.deletedKeys) ? item.deletedKeys : [])
            ]));
            if (basePosts.length > 0) {
              saveTargetCacheEntry(rawVal, {
                ...existingTarget,
                handle: rawVal,
                source: item.source || existingTarget.source,
                displayName: existingTarget.displayName || item.displayName || '',
                userHandle: existingTarget.userHandle || item.userHandle || '',
                sourceTitle: existingTarget.sourceTitle || item.sourceTitle || '',
                sourceSubtitle: existingTarget.sourceSubtitle || item.sourceSubtitle || '',
                avatarUrl: existingTarget.avatarUrl || item.avatarUrl || '',
                posts: basePosts,
                pinnedKeys: Array.isArray(item.pinnedKeys) ? item.pinnedKeys : [],
                pinnedPosts: Array.isArray(item.pinnedPosts) ? item.pinnedPosts : [],
                pinnedCollapsed: Boolean(item.pinnedCollapsed),
                deletedKeys: mergedDeletedKeys
              });
            }
          }
        }
      });
    }

    saveMutedSlotsArray(nextMuted);
    slots.forEach((slot, i) => {
      slot.isMuted = nextMuted[i];
      updateSlotMuteUI(slot);
    });

    if (hasImportedHandles) {
      saveHandlesArray(nextHandles);
      slots.forEach((slot, i) => {
        const nextVal = nextHandles[i] || '';
        const prevInput = slot.monitoredHandle || (slot.handleInput ? slot.handleInput.value.trim() : '');
        const prevKey = getCanonicalTargetKey(prevInput, slot.source);
        const nextKey = getCanonicalTargetKey(nextVal);
        if (prevKey !== nextKey) {
          resetSlotForNewTarget(slot, nextVal, slots);
        } else if (slot.handleInput) {
          slot.handleInput.value = nextVal;
          if (slot.btnClear) {
            slot.btnClear.style.display = nextVal.length > 0 ? 'flex' : 'none';
          }
        }
      });
      // Restore cached data for all handles/channels from target cache archive
      loadSlotCache(slots);
      syncAuthStateFromCache(slots);
    }

    // 4. Apply grid preset and saved layout positions/sizes
    let importedLayout = Array.isArray(settings.gridLayout) ? settings.gridLayout : null;
    if (!importedLayout && Array.isArray(data.slots)) {
      const derived = data.slots
        .filter(s => s && Number.isInteger(s.slotIndex) && (s.w || s.h))
        .map(s => ({
          id: `slot-${s.slotIndex}`,
          slotIndex: s.slotIndex,
          x: Number.isInteger(s.x) ? s.x : undefined,
          y: Number.isInteger(s.y) ? s.y : undefined,
          w: s.w || 1,
          h: s.h || 1
        }));
      if (derived.length > 0) importedLayout = derived;
    }
    if (importedLayout) {
      saveRawGridLayout(importedLayout);
    }

    const rawPreset =
      typeof settings.gridPreset === 'string' && /^\s*\d+\s*x\s*\d+\s*$/i.test(settings.gridPreset)
        ? settings.gridPreset
        : getStoredPreset();
    const { rows: nextRows, cols: nextCols } = parsePreset(rawPreset);
    const nextPreset = `${nextRows}x${nextCols}`;
    saveStoredPreset(nextPreset);
    syncMantineGridPreset(nextPreset);
    currentRows = nextRows;
    currentCols = nextCols;

    if (grid) {
      applyGridLayout({
        grid,
        gridContainer,
        slots,
        rows: nextRows,
        cols: nextCols,
        resetPositions: !importedLayout,
        maxSlots: MAX_SLOTS
      });
      recordCurrentGridLayout();
    }

    // 5. Refresh UI, timers, and settings modal if open
    refreshSlotsContent(slots);
    applyDiscordSoundSetting();
    startPeriodicBackgroundFetch({
      slots,
      bgWebviewsContainer,
      getActiveSlotCount
    });
    if (isSettingsModalOpen()) {
      loadCurrentSettings();
    }

    // Trigger background fetch for any active slot that has a handle/channel but no cached data yet
    const activeSlots = getAttachedSlots();
    const hasUncachedTwitter = activeSlots.some(
      s => s && s.handleInput && s.handleInput.value.trim() && s.source !== 'discord' && s.source !== 'threads' && (!s.loadedPosts || s.loadedPosts.length === 0)
    );
    const hasUncachedThreads = activeSlots.some(
      s => s && s.handleInput && s.handleInput.value.trim() && s.source === 'threads' && (!s.loadedPosts || s.loadedPosts.length === 0)
    );
    const hasUncachedDiscord = activeSlots.some(
      s => s && s.handleInput && s.handleInput.value.trim() && s.source === 'discord' && (!s.loadedPosts || s.loadedPosts.length === 0)
    );
    if (hasUncachedTwitter) {
      setTimeout(() => {
        runBackgroundFetch({ slots, bgWebviewsContainer, getActiveSlotCount });
      }, 600);
    }
    if (hasUncachedThreads) {
      setTimeout(() => {
        runThreadsBackgroundFetch({ slots, bgWebviewsContainer, getActiveSlotCount });
      }, 700);
    }
    if (hasUncachedDiscord) {
      setTimeout(() => {
        runDiscordBackgroundFetch({ slots, bgWebviewsContainer, getActiveSlotCount });
      }, 800);
    }

    const followedCount = nextHandles.filter(Boolean).length;
    showToast(
      t('profile.importSuccess', { count: followedCount }),
      'success',
      3200
    );
  } catch (err) {
    showToast(t('profile.importError', { error: err.message || err }), 'error', 3000);
  }
}

// ----------------------------------------------------
// Lifecycle Initialization & Window Resize
// ----------------------------------------------------
window.addEventListener('DOMContentLoaded', () => {
  const initialLang = getLanguage();
  applyPageLocalization(initialLang);
  if (ipcRenderer) {
    ipcRenderer.send('set-language', { lang: initialLang, persist: false });
  }
  syncLayoutShortcutsToMain();

  initTheme(btnThemeToggle);
  initPostPopup();
  initBackgroundWebviews(bgWebviewsContainer, slots, MAX_SLOTS);

  slots = initSlotsRegistry({
    slotsCount: MAX_SLOTS,
    bgWebviewsContainer,
    onFetch: handleFetchSlot,
    onResize: handleSlotResize,
    onClose: handleSlotClose,
    getGridDimensions
  });

  initTickers({
    onUpdated: () => refreshSlotsContent(slots)
  });
  initNotifications(slots);
  initAuth({
    onExportProfile: () => handleExportProfile(),
    onImportProfile: () => handleImportProfile(),
    onExpiredStateChange: () => {
      updateAllSlotsExpiredUI(slots);
      if (grid) {
        grid.cellHeight(calculateCellHeight(currentRows));
      }
    },
    onLoginSuccess: (platform) => {
      updateAllSlotsExpiredUI(slots);
      if (grid) {
        grid.cellHeight(calculateCellHeight(currentRows));
      }
      const ctx = { slots, bgWebviewsContainer, getActiveSlotCount };
      if (platform === 'discord') {
        setTimeout(() => runDiscordBackgroundFetch(ctx), 300);
      } else if (platform === 'threads') {
        setTimeout(() => runThreadsBackgroundFetch(ctx), 300);
      } else if (platform === 'twitter') {
        setTimeout(() => runTwitterBackgroundFetch(ctx), 300);
      }
    }
  });
  initSettings({
    onExportProfile: (overrides) => handleExportProfile(overrides),
    onImportProfile: () => handleImportProfile(),
    onLanguageChange: (lang) => refreshLocalizedAppUI(lang),
    onSave: (opts = {}) => {
      if (opts && opts.syncedTickersOnly) {
        refreshSlotsContent(slots);
        return;
      }
      startPeriodicBackgroundFetch({
        slots,
        bgWebviewsContainer,
        getActiveSlotCount
      });
      refreshSlotsContent(slots);
      applyDiscordSoundSetting();
    }
  });

  // Close size menus when clicking outside
  document.addEventListener('click', () => closeAllSizeMenus(slots));

  // Initialize GridStack
  const savedPreset = getStoredPreset();
  const { rows, cols } = parsePreset(savedPreset);
  const normalizedPreset = `${rows}x${cols}`;
  if (normalizedPreset !== savedPreset) {
    saveStoredPreset(normalizedPreset);
  }
  syncMantineGridPreset(normalizedPreset);
  currentRows = rows;
  currentCols = cols;

  grid = GridStack.init({
    column: cols,
    cellHeight: calculateCellHeight(rows),
    margin: '3px 2px',
    animate: true,
    float: false,
    handle: '.slot-drag-handle',
    engineClass: createHorizontalSwapEngineClass(GridStack.Engine),
    resizable: {
      handles: 'n,e,se,s,sw,w,nw'
    }
  });
  // Keep slot feeds' scroll positions intact across drag/resize (see grid.js)
  disableGridDomSorting(grid);
  configureGridEmptySlots(grid, handleAddSlotAt);

  // Apply layout
  applyGridLayout({
    grid,
    gridContainer,
    slots,
    rows,
    cols,
    resetPositions: false,
    maxSlots: MAX_SLOTS
  });
  layoutHistory.reset(captureGridSnapshot(grid, currentRows, currentCols));

  // Initialize smooth column section hover expand/squeeze effect
  initColumnHoverEffect({
    gridContainer,
    slots,
    getGrid: () => grid,
    getGridDimensions,
    onInteractionStart: () => layoutHistory.beginInteraction(),
    onInteractionEnd: () =>
      layoutHistory.endInteraction(captureGridSnapshot(grid, currentRows, currentCols))
  });

  // Restore cached posts and synchronize login expiration state
  loadSlotCache(slots);
  syncAuthStateFromCache(slots);

  // If any active Twitter or Discord slot has legacy cached messages from before image URL extraction,
  // automatically refresh in the background once to populate inline image thumbnails.
  const hasLegacyTwitterCache = getAttachedSlots().some(
    s => s && s.source !== 'discord' && s.source !== 'threads' && Array.isArray(s.loadedPosts) && s.loadedPosts.some(m => !Array.isArray(m.images))
  );
  if (hasLegacyTwitterCache) {
    setTimeout(() => {
      runBackgroundFetch({
        slots,
        bgWebviewsContainer,
        getActiveSlotCount
      });
    }, 900);
  }

  const hasLegacyDiscordCache = getAttachedSlots().some(
    s => s && s.source === 'discord' && Array.isArray(s.loadedPosts) && s.loadedPosts.some(m => !Array.isArray(m.images))
  );
  if (hasLegacyDiscordCache) {
    setTimeout(() => {
      runDiscordBackgroundFetch({
        slots,
        bgWebviewsContainer,
        getActiveSlotCount
      });
    }, 1200);
  }

  // Save on layout changes (drag, resize) & synchronize size UI
  grid.on('change', (event, items) => {
    if (Array.isArray(items)) {
      items.forEach(item => {
        const idx = parseInt(item.el.getAttribute('data-slot-index'), 10);
        if (!isNaN(idx) && slots[idx]) {
          updateSlotSizeUI(slots[idx], item.w || 1, item.h || 1);
        }
      });
    }
    saveGridLayout(grid);
    syncGridSlotsState(grid, slots, { rows: currentRows, cols: currentCols });
    recordCurrentGridLayout();
  });

  // Grid layout picker selection change (1x1 to 4x4)
  window.addEventListener('theysay:grid-preset-change', (e) => {
    const rawVal = e && e.detail && e.detail.preset;
    if (!rawVal) return;
    const { rows: nextRows, cols: nextCols } = parsePreset(rawVal);
    const normalized = `${nextRows}x${nextCols}`;
    saveStoredPreset(normalized);
    currentRows = nextRows;
    currentCols = nextCols;
    applyGridLayout({
      grid,
      gridContainer,
      slots,
      rows: nextRows,
      cols: nextCols,
      resetPositions: true,
      maxSlots: MAX_SLOTS
    });
    recordCurrentGridLayout();
  });

  if (ipcRenderer) {
    ipcRenderer.on('global-escape', () => {
      closeMantineLayoutPicker();
    });
    ipcRenderer.on('layout-undo', (event, meta) => {
      triggerLayoutHistoryStep('undo', {
        fromMainIpc: true,
        isNativeEdit: Boolean(meta && meta.isNativeEditUndo)
      });
    });
    ipcRenderer.on('layout-redo', (event, meta) => {
      triggerLayoutHistoryStep('redo', {
        fromMainIpc: true,
        isNativeEdit: Boolean(meta && meta.isNativeEditRedo)
      });
    });
  }

  // Fallback keyboard listener when keydown reaches renderer directly (e.g. synthetic events)
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (isEditableElement(document.activeElement)) return;
    if (isSettingsModalOpen() || isPostPopupOpen()) return;

    const platform = typeof process !== 'undefined' ? process.platform : undefined;
    const undoShortcut = getLayoutUndoShortcut();
    const redoShortcut = getLayoutRedoShortcut();

    if (matchesShortcut(undoShortcut, e, platform)) {
      e.preventDefault();
      triggerLayoutHistoryStep('undo', { fromMainIpc: false });
    } else if (
      matchesShortcut(redoShortcut, e, platform) ||
      (platform !== 'darwin' &&
        redoShortcut === DEFAULT_REDO_SHORTCUT &&
        !matchesShortcut(undoShortcut, e, platform) &&
        isNativeEditRedoEvent(e, platform))
    ) {
      e.preventDefault();
      triggerLayoutHistoryStep('redo', { fromMainIpc: false });
    }
  });

  // Mark all posts as read button
  if (btnMarkAllRead) {
    btnMarkAllRead.addEventListener('click', () => markAllPostsAsRead(slots));
  }

  // Responsive dynamic cellHeight on window resize
  window.addEventListener('resize', () => {
    if (grid) {
      grid.cellHeight(calculateCellHeight(currentRows));
    }
  });

  // Start periodic 10-minute background fetch
  startPeriodicBackgroundFetch({
    slots,
    bgWebviewsContainer,
    getActiveSlotCount
  });

  // Start automatic GitHub Releases version check
  startAutoUpdateCheck();

  // Launch first-run onboarding guided tour if not yet completed
  initOnboarding({ slots });
});
