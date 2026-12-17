const { app, BrowserWindow, ipcMain, session, Menu, shell, Notification, screen, dialog, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const Store = require('electron-store');
const englishWords = require('an-array-of-english-words');
const { LRUCache } = require('lru-cache');
const { getPreviewFromContent } = require('link-preview-js');
const { DISCORD_PARTITION, THREADS_PARTITION, THREADS_LOGIN_URL } = require('./src/core/constants');
const { TWEET_EMBED_ENHANCEMENT_SCRIPT, fetchFullTweetData } = require('./src/ui/tweet_embed');
const { t, setActiveLanguageOverride } = require('./src/core/i18n');
const {
  isUrlHostMatching,
  extractTwitterStatusId,
  isGenericTwitterTitle,
  cleanUrlTitleString
} = require('./src/core/utils');
const {
  setMockReleaseData,
  getLastUpdateState,
  checkForUpdates,
  downloadUpdate,
  applyDownloadedUpdate
} = require('./src/core/updater');
const { HistoryDatabase } = require('./src/core/history-db');
const { addTickerSymbols, setLastSyncedDate } = require('./src/core/ticker-matcher');
const {
  DEFAULT_UNDO_SHORTCUT,
  DEFAULT_REDO_SHORTCUT,
  normalizeShortcut,
  matchesShortcut,
  isNativeEditUndoEvent,
  isNativeEditRedoEvent
} = require('./src/core/shortcuts');
const TICKER_DATA_PATH = path
  .join(__dirname, 'data', 'ticker-data.json')
  .replace('app.asar', 'app.asar.unpacked');
const tickerData = require('./data/ticker-data.json');
const pkgJson = require('./package.json');
const APP_VERSION = (pkgJson && pkgJson.version) || app.getVersion();

app.name = 'TheySay';
const IS_BACKGROUND_TEST =
  process.env.THEYSAY_BACKGROUND_TEST === '1' && process.platform === 'darwin';
if (IS_BACKGROUND_TEST) {
  if (typeof app.setActivationPolicy === 'function') {
    try {
      app.setActivationPolicy('accessory');
    } catch (_) {}
  }
  if (app.dock) {
    app.dock.hide();
  }
}
if (process.env.THEYSAY_USER_DATA_DIR) {
  app.setPath('userData', process.env.THEYSAY_USER_DATA_DIR);
}
if (typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId('com.laike9m.theysay');
}

const ICON_PATH = path.join(__dirname, 'assets', 'icon.png');
const DEFAULT_WINDOW_WIDTH = 1140;
const DEFAULT_WINDOW_HEIGHT = 740;
const MIN_WINDOW_WIDTH = 850;
const MIN_WINDOW_HEIGHT = 650;

const preferencesStore = new Store({
  name: 'preferences',
  cwd: app.getPath('userData'),
  clearInvalidConfig: true
});

const windowStateStore = new Store({
  name: 'window-state',
  cwd: app.getPath('userData'),
  clearInvalidConfig: true
});

let historyDb = null;

function getHistoryDb() {
  if (!historyDb) {
    const dbPath = path.join(app.getPath('userData'), 'theysay.db');
    historyDb = new HistoryDatabase(dbPath);
  }
  return historyDb;
}

ipcMain.on('history-db-sync', (event, req) => {
  try {
    const db = getHistoryDb();
    const op = req && req.op;
    let data = null;
    switch (op) {
      case 'getSlotCache':
        data = db.getSlotCache(req.options || {});
        break;
      case 'saveSlotEntry':
        data = db.saveSlotEntry(req.slotIndex, req.data);
        break;
      case 'saveAllSlotCache':
        data = db.saveAllSlotCache(req.cache);
        break;
      case 'getTargetCache':
        data = db.getTargetCache(req.options || {});
        break;
      case 'saveTargetCache':
        data = db.saveTargetCache(req.targetCache);
        break;
      case 'saveTargetEntry':
        data = db.saveTargetEntry(req.handleOrUrl, req.data, req.options || {});
        break;
      case 'getTargetEntry':
        data = db.getTargetEntry(req.handleOrUrl, req.sourceHint, req.options || {});
        break;
      case 'getTargetKeys':
        data = db.getTargetKeys(req.handleOrUrl, req.sourceHint);
        break;
      case 'markTargetPostsRead':
        data = db.markTargetPostsRead(
          req.handleOrUrl,
          req.sourceHint,
          req.postKeys,
          req.maxReadTimestamp
        );
        break;
      case 'markAllTargetPostsRead':
        data = db.markAllTargetPostsRead(
          req.handleOrUrl,
          req.sourceHint,
          req.maxReadTimestamp
        );
        break;
      case 'deleteTargetPosts':
        data = db.deleteTargetPosts(
          req.handleOrUrl,
          req.sourceHint,
          req.postKeys
        );
        break;
      case 'hasCachedPostsForSource':
        data = db.hasCachedPostsForSource(req.source);
        break;
      case 'migrateLegacyCaches':
        data = db.migrateLegacyCaches({
          slotCache: req.slotCache,
          targetCache: req.targetCache
        });
        break;
      case 'clearAll':
        data = db.clearAll();
        break;
      case 'getStats':
        data = db.getStats();
        break;
      default:
        throw new Error(`Unknown history-db op: ${op}`);
    }
    event.returnValue = { ok: true, data };
  } catch (err) {
    console.warn('[HistoryDB] IPC error:', err && err.message ? err.message : err);
    event.returnValue = { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

function loadSavedLanguagePreference() {
  try {
    const lang = preferencesStore.get('language');
    if (lang === 'en' || lang === 'zh') {
      return lang;
    }
  } catch (_) {}
  return null;
}

function saveLanguagePreference(lang) {
  try {
    if (lang === 'en' || lang === 'zh') {
      preferencesStore.set('language', lang);
    } else {
      preferencesStore.delete('language');
    }
  } catch (err) {
    console.warn('[Preferences] Failed to save language preference:', err.message);
  }
}

function normalizeThemePreference(pref) {
  const v = String(pref || '').trim().toLowerCase();
  if (v === 'dark' || v === 'light' || v === 'system') return v;
  return 'light';
}

function loadSavedThemePreference() {
  try {
    const saved = preferencesStore.get('themePreference');
    if (saved === 'light' || saved === 'dark' || saved === 'system') {
      return saved;
    }
  } catch (_) {}
  return 'light';
}

function getWindowCanvasColor() {
  return nativeTheme.shouldUseDarkColors ? '#090d14' : '#e0e3eb';
}

function applyNativeThemePreference(pref, { persist = true } = {}) {
  const normalized = normalizeThemePreference(pref);
  try {
    nativeTheme.themeSource = normalized;
  } catch (_) {}
  if (persist) {
    try {
      preferencesStore.set('themePreference', normalized);
    } catch (err) {
      console.warn('[Preferences] Failed to save theme preference:', err.message);
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setBackgroundColor(getWindowCanvasColor());
    } catch (_) {}
  }
  return {
    themeSource: nativeTheme.themeSource,
    shouldUseDarkColors: nativeTheme.shouldUseDarkColors
  };
}

function getDefaultWindowState() {
  let width = DEFAULT_WINDOW_WIDTH;
  let height = DEFAULT_WINDOW_HEIGHT;
  try {
    const primary =
      screen && typeof screen.getPrimaryDisplay === 'function'
        ? screen.getPrimaryDisplay()
        : null;
    const area = primary && (primary.workArea || primary.bounds);
    if (area && area.width > 0 && area.height > 0) {
      width = Math.min(DEFAULT_WINDOW_WIDTH, Math.round(area.width * 0.78));
      height = Math.min(DEFAULT_WINDOW_HEIGHT, Math.round(area.height * 0.80));
      width = Math.max(Math.min(MIN_WINDOW_WIDTH, area.width - 40), width);
      height = Math.max(Math.min(MIN_WINDOW_HEIGHT, area.height - 40), height);
    }
  } catch (_) {}
  return {
    width,
    height,
    isMaximized: false,
    isFullScreen: false
  };
}

function loadWindowState() {
  const defaultState = getDefaultWindowState();

  try {
    const saved = windowStateStore.store;
    if (!saved || typeof saved !== 'object' || Object.keys(saved).length === 0) {
      return defaultState;
    }

    let width = Number.isFinite(saved.width)
      ? Math.max(MIN_WINDOW_WIDTH, Math.round(saved.width))
      : defaultState.width;
    let height = Number.isFinite(saved.height)
      ? Math.max(MIN_WINDOW_HEIGHT, Math.round(saved.height))
      : defaultState.height;
    let x = Number.isFinite(saved.x) ? Math.round(saved.x) : undefined;
    let y = Number.isFinite(saved.y) ? Math.round(saved.y) : undefined;

    const displays = screen.getAllDisplays();
    if (Array.isArray(displays) && displays.length > 0 && x !== undefined && y !== undefined) {
      const isVisibleOnAnyDisplay = displays.some((d) => {
        const area = d.workArea || d.bounds;
        return (
          x < area.x + area.width - 100 &&
          x + width > area.x + 100 &&
          y < area.y + area.height - 60 &&
          y + height > area.y
        );
      });

      if (!isVisibleOnAnyDisplay) {
        x = undefined;
        y = undefined;
        const primaryArea = screen.getPrimaryDisplay().workArea;
        if (primaryArea) {
          width = Math.max(MIN_WINDOW_WIDTH, Math.min(width, primaryArea.width));
          height = Math.max(MIN_WINDOW_HEIGHT, Math.min(height, primaryArea.height));
        }
      }
    }

    return {
      x,
      y,
      width,
      height,
      isMaximized: Boolean(saved.isMaximized),
      isFullScreen: Boolean(saved.isFullScreen)
    };
  } catch (err) {
    return defaultState;
  }
}

// Derive a clean Chrome User-Agent and matching Client Hints directly from Electron's
// native Chromium runtime by stripping Electron/TheySay tokens and reducing Chrome/<major>.x.y.z to .0.0.0.
const CHROME_FULL_VERSION = process.versions.chrome || '132.0.0.0';
const CHROME_MAJOR_VERSION = CHROME_FULL_VERSION.split('.')[0] || '132';
const CHROME_CH_PLATFORM =
  process.platform === 'win32'
    ? 'Windows'
    : process.platform === 'darwin'
      ? 'macOS'
      : 'Linux';
const CHROME_SEC_CH_UA = `"Chromium";v="${CHROME_MAJOR_VERSION}", "Google Chrome";v="${CHROME_MAJOR_VERSION}", "Not:A-Brand";v="24"`;
const CHROME_SEC_CH_UA_FULL_VERSION_LIST = `"Chromium";v="${CHROME_FULL_VERSION}", "Google Chrome";v="${CHROME_FULL_VERSION}", "Not:A-Brand";v="24.0.0.0"`;

const CHROME_USER_AGENT = app.userAgentFallback
  .replace(/\s+(?:Electron|TheySay)\/\S+/gi, '')
  .replace(/Chrome\/(\d+)\.\d+\.\d+\.\d+/, 'Chrome/$1.0.0.0');
const DISCORD_USER_AGENT = CHROME_USER_AGENT;
app.userAgentFallback = CHROME_USER_AGENT;

// Disable Blink AutomationControlled flag so Google BotGuard (accounts.google.com)
// and Cloudflare do not block embedded OAuth popups via navigator.webdriver.
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
// Suppress noisy Chromium internal warnings and OS kernel mismatch logs on macOS
app.commandLine.appendSwitch('log-level', '3');
app.commandLine.appendSwitch('disable-logging');
// Expand Chromium disk and media cache to speed up tweet embeds & static assets
app.commandLine.appendSwitch('disk-cache-size', '524288000'); // 500MB
app.commandLine.appendSwitch('media-cache-size', '268435456'); // 250MB

let mainWindow = null;
let loginWindow = null;
let discordLoginWindow = null;
let threadsLoginWindow = null;
let currentAppBadgeCount = 0;
let layoutUndoShortcut = DEFAULT_UNDO_SHORTCUT;
let layoutRedoShortcut = DEFAULT_REDO_SHORTCUT;
let isRecordingShortcut = false;
const activeNotifications = new Set();

const DISABLE_WEB_BADGING_SCRIPT = `
  try {
    if (typeof Navigator !== 'undefined' && Navigator.prototype) {
      Navigator.prototype.setAppBadge = () => Promise.resolve();
      Navigator.prototype.clearAppBadge = () => Promise.resolve();
    }
  } catch (_) {}
`;

function applyAppBadgeCount(count) {
  const nextCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  currentAppBadgeCount = nextCount;
  if (IS_BACKGROUND_TEST) return;
  try {
    if (typeof app.setBadgeCount === 'function') {
      app.setBadgeCount(nextCount);
    }
  } catch (_) {}
  if (process.platform === 'darwin' && app.dock && typeof app.dock.setBadge === 'function') {
    try {
      app.dock.setBadge(nextCount > 0 ? String(nextCount) : '');
    } catch (_) {}
  }
}

function enforceHostAppBadge() {
  if (IS_BACKGROUND_TEST) return;
  const expectedBadge = currentAppBadgeCount > 0 ? String(currentAppBadgeCount) : '';
  const countDrifted =
    typeof app.getBadgeCount === 'function' && app.getBadgeCount() !== currentAppBadgeCount;
  const dockDrifted =
    process.platform === 'darwin' &&
    app.dock &&
    typeof app.dock.getBadge === 'function' &&
    app.dock.getBadge() !== expectedBadge;
  if (countDrifted || dockDrifted) {
    applyAppBadgeCount(currentAppBadgeCount);
  }
}

function createWindow() {
  const windowState = loadWindowState();

  const windowOptions = {
    width: windowState.width,
    height: windowState.height,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    center: !(typeof windowState.x === 'number' && typeof windowState.y === 'number'),
    backgroundColor: getWindowCanvasColor(),
    show: !IS_BACKGROUND_TEST,
    paintWhenInitiallyHidden: true,
    title: t('app.mainWindowTitle'),
    icon: ICON_PATH,
    webPreferences: {
      webviewTag: true,
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false
    }
  };

  if (typeof windowState.x === 'number' && typeof windowState.y === 'number') {
    windowOptions.x = windowState.x;
    windowOptions.y = windowState.y;
  }

  mainWindow = new BrowserWindow(windowOptions);

  if (!IS_BACKGROUND_TEST) {
    if (windowState.isFullScreen) {
      mainWindow.setFullScreen(true);
    } else if (windowState.isMaximized && process.platform !== 'darwin') {
      mainWindow.maximize();
    }
  }

  let currentWindowState = {
    x: windowState.x,
    y: windowState.y,
    width: windowState.width,
    height: windowState.height,
    isMaximized: Boolean(windowState.isMaximized),
    isFullScreen: Boolean(windowState.isFullScreen)
  };
  let saveStateTimer = null;

  const updateWindowStateFromWindow = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const isMaximized = mainWindow.isMaximized();
    const isFullScreen = mainWindow.isFullScreen();
    const isMinimized = mainWindow.isMinimized();

    currentWindowState.isMaximized = isMaximized;
    currentWindowState.isFullScreen = isFullScreen;

    const canRecordNormalBounds =
      process.platform === 'darwin'
        ? !isFullScreen && !isMinimized
        : !isMaximized && !isFullScreen && !isMinimized;

    if (canRecordNormalBounds) {
      const bounds = mainWindow.getBounds();
      if (bounds.width >= MIN_WINDOW_WIDTH && bounds.height >= MIN_WINDOW_HEIGHT) {
        currentWindowState.x = bounds.x;
        currentWindowState.y = bounds.y;
        currentWindowState.width = bounds.width;
        currentWindowState.height = bounds.height;
      }
    }
  };

  const writeWindowStateSync = () => {
    if (saveStateTimer) {
      clearTimeout(saveStateTimer);
      saveStateTimer = null;
    }
    updateWindowStateFromWindow();
    try {
      const stateToSave = {
        width: currentWindowState.width,
        height: currentWindowState.height,
        isMaximized: Boolean(currentWindowState.isMaximized),
        isFullScreen: Boolean(currentWindowState.isFullScreen)
      };
      if (typeof currentWindowState.x === 'number') stateToSave.x = currentWindowState.x;
      if (typeof currentWindowState.y === 'number') stateToSave.y = currentWindowState.y;
      windowStateStore.set(stateToSave);
    } catch (err) {
      console.warn('[WindowState] Failed to save window state:', err.message);
    }
  };

  const scheduleSaveWindowState = () => {
    updateWindowStateFromWindow();
    if (saveStateTimer) {
      clearTimeout(saveStateTimer);
    }
    saveStateTimer = setTimeout(() => {
      saveStateTimer = null;
      writeWindowStateSync();
    }, 150);
  };

  mainWindow.on('resize', scheduleSaveWindowState);
  mainWindow.on('move', scheduleSaveWindowState);
  mainWindow.on('maximize', scheduleSaveWindowState);
  mainWindow.on('unmaximize', scheduleSaveWindowState);
  mainWindow.on('enter-full-screen', scheduleSaveWindowState);
  mainWindow.on('leave-full-screen', scheduleSaveWindowState);
  mainWindow.on('close', () => {
    writeWindowStateSync();
    flushAllSessionsStorageData();
  });

  mainWindow.loadFile('index.html');

  // Block automatic popups from embedded tweet iframes; external links
  // open explicitly via postMessage (theysay-open-external).
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url && url.includes('#__theysay_open')) {
      shell.openExternal(url.replace('#__theysay_open', ''));
    }
    return { action: 'deny' };
  });

  const injectIntoEmbedFrames = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      const frames = mainWindow.webContents.mainFrame.framesInSubtree || [];
      for (const frame of frames) {
        if (frame && !frame.isDestroyed() && frame.url && frame.url.includes('platform.twitter.com/embed/')) {
          frame.executeJavaScript(TWEET_EMBED_ENHANCEMENT_SCRIPT).catch(() => {});
        }
      }
    } catch (_) {}
  };

  mainWindow.webContents.on('frame-created', (event, { frame }) => {
    if (!frame) return;
    frame.on('dom-ready', () => {
      if (!frame.isDestroyed() && frame.url && frame.url.includes('platform.twitter.com/embed/')) {
        frame.executeJavaScript(TWEET_EMBED_ENHANCEMENT_SCRIPT).catch(() => {});
      }
    });
  });

  mainWindow.webContents.on('did-frame-finish-load', (event, isMainFrame) => {
    if (!isMainFrame) {
      injectIntoEmbedFrames();
    }
  });

  // Ensure Cmd+R / Ctrl+R reloads, configured layout undo/redo shortcuts trigger multi-step
  // layout undo/redo, and Escape closes open popups across frames.
  mainWindow.webContents.on('did-start-loading', () => {
    isRecordingShortcut = false;
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown') {
      if (isRecordingShortcut) {
        return;
      }
      const key = String(input.key || '').toLowerCase();

      if ((input.meta || input.control) && !input.alt && !input.shift && key === 'r') {
        event.preventDefault();
        mainWindow.reload();
      } else if (matchesShortcut(layoutUndoShortcut, input, process.platform)) {
        event.preventDefault();
        mainWindow.webContents.send('layout-undo', {
          isNativeEditUndo: isNativeEditUndoEvent(input, process.platform)
        });
      } else if (
        matchesShortcut(layoutRedoShortcut, input, process.platform) ||
        (process.platform !== 'darwin' &&
          layoutRedoShortcut === DEFAULT_REDO_SHORTCUT &&
          !matchesShortcut(layoutUndoShortcut, input, process.platform) &&
          isNativeEditRedoEvent(input, process.platform))
      ) {
        event.preventDefault();
        mainWindow.webContents.send('layout-redo', {
          isNativeEditRedo: isNativeEditRedoEvent(input, process.platform)
        });
      } else if (input.key === 'Escape') {
        mainWindow.webContents.send('global-escape');
      }
    }
  });

  mainWindow.on('closed', () => {
    isRecordingShortcut = false;
    mainWindow = null;
  });
}

const DISCORD_PRELOAD_RAW_PATH = path.join(__dirname, 'src', 'data', 'discord-preload.js');
const DISCORD_PRELOAD_UNPACKED_PATH = DISCORD_PRELOAD_RAW_PATH.replace('app.asar', 'app.asar.unpacked');
const DISCORD_PRELOAD_PATH = fs.existsSync(DISCORD_PRELOAD_UNPACKED_PATH)
  ? DISCORD_PRELOAD_UNPACKED_PATH
  : DISCORD_PRELOAD_RAW_PATH;

const STEALTH_PRELOAD_RAW_PATH = path.join(__dirname, 'src', 'data', 'stealth-preload.js');
const STEALTH_PRELOAD_UNPACKED_PATH = STEALTH_PRELOAD_RAW_PATH.replace('app.asar', 'app.asar.unpacked');
const STEALTH_PRELOAD_PATH = fs.existsSync(STEALTH_PRELOAD_UNPACKED_PATH)
  ? STEALTH_PRELOAD_UNPACKED_PATH
  : STEALTH_PRELOAD_RAW_PATH;

function configureSocialSession(partitionSession, extraPreloads = []) {
  if (!partitionSession) return;
  try {
    partitionSession.setUserAgent(CHROME_USER_AGENT);
  } catch (_) {}

  const preloadEntries = [
    { id: 'theysay-stealth-preload', filePath: STEALTH_PRELOAD_PATH },
    ...extraPreloads
  ].filter((entry) => entry && entry.filePath && fs.existsSync(entry.filePath));

  try {
    if (typeof partitionSession.registerPreloadScript === 'function') {
      const existingPreloads =
        typeof partitionSession.getPreloadScripts === 'function'
          ? partitionSession.getPreloadScripts()
          : [];
      const existingIds = new Set(existingPreloads.map((p) => p && p.id));
      for (const entry of preloadEntries) {
        if (!existingIds.has(entry.id)) {
          partitionSession.registerPreloadScript({
            type: 'frame',
            id: entry.id,
            filePath: entry.filePath
          });
        }
      }
    } else if (typeof partitionSession.setPreloads === 'function') {
      partitionSession.setPreloads(preloadEntries.map((entry) => entry.filePath));
    }
  } catch (_) {}

  if (partitionSession.webRequest && typeof partitionSession.webRequest.onBeforeSendHeaders === 'function') {
    partitionSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = {};
      const rawHeaders = details.requestHeaders || {};
      let hasUa = false;
      let hasSecChUa = false;
      let hasSecChUaMobile = false;
      let hasSecChUaPlatform = false;

      for (const [key, val] of Object.entries(rawHeaders)) {
        const lower = key.toLowerCase();
        if (lower === 'user-agent') {
          headers[key] = CHROME_USER_AGENT;
          hasUa = true;
        } else if (lower === 'sec-ch-ua') {
          headers[key] = CHROME_SEC_CH_UA;
          hasSecChUa = true;
        } else if (lower === 'sec-ch-ua-full-version-list') {
          headers[key] = CHROME_SEC_CH_UA_FULL_VERSION_LIST;
        } else if (lower === 'sec-ch-ua-full-version') {
          headers[key] = `"${CHROME_FULL_VERSION}"`;
        } else if (lower === 'sec-ch-ua-platform') {
          headers[key] = `"${CHROME_CH_PLATFORM}"`;
          hasSecChUaPlatform = true;
        } else if (lower === 'sec-ch-ua-mobile') {
          headers[key] = '?0';
          hasSecChUaMobile = true;
        } else {
          headers[key] = val;
        }
      }

      if (!hasUa) {
        headers['User-Agent'] = CHROME_USER_AGENT;
      }
      if (
        typeof details.url === 'string' &&
        (details.url.startsWith('https://') ||
          details.url.startsWith('http://127.0.0.1') ||
          details.url.startsWith('http://localhost'))
      ) {
        if (!hasSecChUa) {
          headers['sec-ch-ua'] = CHROME_SEC_CH_UA;
        }
        if (!hasSecChUaMobile) {
          headers['sec-ch-ua-mobile'] = '?0';
        }
        if (!hasSecChUaPlatform) {
          headers['sec-ch-ua-platform'] = `"${CHROME_CH_PLATFORM}"`;
        }
      }

      callback({ requestHeaders: headers });
    });
  }
}

let discordAllowTokenClear = false;

function flushAllSessionsStorageData() {
  try {
    session.defaultSession.flushStorageData();
  } catch (_) {}
  try {
    session.fromPartition(DISCORD_PARTITION).flushStorageData();
  } catch (_) {}
  try {
    session.fromPartition(THREADS_PARTITION).flushStorageData();
  } catch (_) {}
  try {
    session.fromPartition('persist:x_session').flushStorageData();
  } catch (_) {}
}

function scanLevelDbForDiscordAuth() {
  try {
    const leveldbDir = path.join(
      app.getPath('userData'),
      'Partitions',
      'discord_session',
      'Local Storage',
      'leveldb'
    );
    if (!fs.existsSync(leveldbDir)) return null;
    const files = fs
      .readdirSync(leveldbDir)
      .filter((f) => f.endsWith('.log') || f.endsWith('.ldb'))
      .map((f) => {
        const fullPath = path.join(leveldbDir, f);
        let mtime = 0;
        try {
          mtime = fs.statSync(fullPath).mtimeMs;
        } catch (_) {}
        return { f, fullPath, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    let foundToken = '';
    let foundUserId = '';
    let foundTokensObj = null;
    let foundMultiAccount = null;

    const tokensRegex =
      /\{[^{}]*"(\d{15,22})"\s*:\s*"((?:mfa\.[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}))"[^{}]*\}/g;
    const rawTokenRegex =
      /(?:mfa\.[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,})/g;
    const maRegex =
      /\{"_state":\{"users":\[\{"id":"(\d{15,22})"[^\r\n]*?\}\],"canUseMultiAccountMobile":(?:true|false)\},"_version":\d+\}/g;

    for (const file of files) {
      let text = '';
      try {
        text = fs.readFileSync(file.fullPath).toString('latin1');
      } catch (_) {
        continue;
      }

      if (!foundToken) {
        let m;
        while ((m = tokensRegex.exec(text)) !== null) {
          try {
            const parsed = JSON.parse(m[0]);
            if (parsed && typeof parsed === 'object') {
              foundUserId = m[1];
              foundToken = m[2];
              foundTokensObj = parsed;
            }
          } catch (_) {}
        }
      }

      if (!foundToken) {
        const tokenMatches = text.match(rawTokenRegex);
        if (tokenMatches && tokenMatches.length > 0) {
          foundToken = tokenMatches[tokenMatches.length - 1];
        }
      }

      if (!foundMultiAccount) {
        let ma;
        while ((ma = maRegex.exec(text)) !== null) {
          try {
            const parsed = JSON.parse(ma[0]);
            if (
              parsed &&
              parsed._state &&
              Array.isArray(parsed._state.users) &&
              parsed._state.users.length > 0
            ) {
              parsed._state.users.forEach((u) => {
                if (u && typeof u === 'object') u.tokenStatus = 2;
              });
              foundMultiAccount = parsed;
              if (!foundUserId) foundUserId = ma[1];
            }
          } catch (_) {}
        }
      }

      if (foundToken && foundMultiAccount) break;
    }

    if (!foundToken) return null;
    const tokens = foundTokensObj && typeof foundTokensObj === 'object' ? { ...foundTokensObj } : {};
    if (foundUserId && !tokens[foundUserId]) {
      tokens[foundUserId] = foundToken;
    }

    return {
      token: foundToken,
      userId: foundUserId || '',
      tokens,
      multiAccountStore: foundMultiAccount,
      updatedAt: Date.now()
    };
  } catch (_) {
    return null;
  }
}

function saveDiscordAuthBackup(payload) {
  if (!payload || typeof payload !== 'object') return null;
  try {
    const prev = preferencesStore.get('discordAuthBackup') || {};
    const token =
      typeof payload.token === 'string' && payload.token.trim()
        ? payload.token.trim().replace(/^"+|"+$/g, '')
        : typeof prev.token === 'string'
          ? prev.token
          : '';
    if (!token) return null;

    let userId =
      typeof payload.userId === 'string' && payload.userId.trim()
        ? payload.userId.trim()
        : typeof prev.userId === 'string'
          ? prev.userId
          : '';

    const mergedTokens = {
      ...(prev.tokens && typeof prev.tokens === 'object' ? prev.tokens : {}),
      ...(payload.tokens && typeof payload.tokens === 'object' ? payload.tokens : {})
    };

    if (!userId) {
      const uidKey = Object.keys(mergedTokens).find((k) => /^\d{15,22}$/.test(k));
      if (uidKey) userId = uidKey;
    }
    if (userId) {
      mergedTokens[userId] = token;
    }

    let multiAccountStore =
      payload.multiAccountStore && typeof payload.multiAccountStore === 'object'
        ? payload.multiAccountStore
        : prev.multiAccountStore && typeof prev.multiAccountStore === 'object'
          ? prev.multiAccountStore
          : null;

    if (
      multiAccountStore &&
      multiAccountStore._state &&
      Array.isArray(multiAccountStore._state.users)
    ) {
      multiAccountStore._state.users.forEach((u) => {
        if (u && typeof u === 'object') {
          u.tokenStatus = 2;
          if (!userId && u.id) userId = String(u.id);
        }
      });
    }

    const nextBackup = {
      token,
      userId,
      tokens: mergedTokens,
      multiAccountStore,
      updatedAt: Date.now()
    };

    preferencesStore.set('discordAuthBackup', nextBackup);
    preferencesStore.delete('discordAuthBackupCleared');
    return nextBackup;
  } catch (_) {
    return null;
  }
}

function clearDiscordAuthBackup() {
  try {
    preferencesStore.delete('discordAuthBackup');
    preferencesStore.set('discordAuthBackupCleared', true);
  } catch (_) {}
}

function getOrRecoverDiscordAuthBackup() {
  try {
    const saved = preferencesStore.get('discordAuthBackup');
    if (saved && typeof saved === 'object' && typeof saved.token === 'string' && saved.token.trim()) {
      return saved;
    }
    if (preferencesStore.get('discordAuthBackupCleared') === true) {
      return null;
    }
    const recovered = scanLevelDbForDiscordAuth();
    if (recovered && recovered.token) {
      return saveDiscordAuthBackup(recovered);
    }
  } catch (_) {}
  return null;
}

async function verifyDiscordTokenOnline(token) {
  if (!token || typeof token !== 'string') {
    return { valid: false, revoked: false };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch('https://discord.com/api/v9/users/@me', {
      headers: {
        Authorization: token,
        'User-Agent': DISCORD_USER_AGENT,
        Accept: 'application/json'
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (res.status === 200) {
      const user = await res.json().catch(() => null);
      if (user && user.id) {
        return { valid: true, revoked: false, user };
      }
      return { valid: true, revoked: false };
    }
    if (res.status === 401 || res.status === 403) {
      return { valid: false, revoked: true };
    }
    return { valid: true, revoked: false, transient: true };
  } catch (_) {
    clearTimeout(timer);
    return { valid: true, revoked: false, offline: true };
  }
}

function enrichDiscordBackupWithUser(backup, user) {
  if (!backup || !user || !user.id) return backup;
  const userId = String(user.id);
  const existingMa = backup.multiAccountStore;
  let multiAccountStore = existingMa;
  if (
    !multiAccountStore ||
    !multiAccountStore._state ||
    !Array.isArray(multiAccountStore._state.users) ||
    multiAccountStore._state.users.length === 0
  ) {
    multiAccountStore = {
      _state: {
        users: [
          {
            id: userId,
            avatar: user.avatar || null,
            username: user.username || '',
            discriminator: user.discriminator || '0',
            tokenStatus: 2,
            pushSyncToken: null
          }
        ],
        canUseMultiAccountMobile: false
      },
      _version: 1
    };
  }
  return (
    saveDiscordAuthBackup({
      ...backup,
      userId,
      tokens: { ...(backup.tokens || {}), [userId]: backup.token },
      multiAccountStore
    }) || backup
  );
}

function buildDiscordRuntimeSyncScript(backup, allowClear = false) {
  return `
  (() => {
    try {
      const BACKUP = ${JSON.stringify(backup || null)};
      const ALLOW_CLEAR = ${JSON.stringify(Boolean(allowClear))};
      window.__theysayAllowDiscordTokenClear = ALLOW_CLEAR;

      // 1. Neutralize Discord's DevTools dimension check (outerWidth/outerHeight - innerWidth/innerHeight > 160)
      try {
        Object.defineProperty(window, 'outerWidth', {
          get: () => window.innerWidth,
          configurable: true
        });
        Object.defineProperty(window, 'outerHeight', {
          get: () => window.innerHeight,
          configurable: true
        });
      } catch (_) {}

      // 2. Locate Discord's localStorage object even after Discord runs "delete window.localStorage"
      const findDiscordLS = () => {
        try {
          if (window.localStorage) return window.localStorage;
        } catch (_) {}
        if (window.__theysayDiscordLS) return window.__theysayDiscordLS;
        if (window.__d6gp33cibjs) return window.__d6gp33cibjs;
        try {
          const names = Object.getOwnPropertyNames(window);
          for (let i = 0; i < names.length; i++) {
            const k = names[i];
            if (k === 'sessionStorage' || k === 'localStorage') continue;
            try {
              const val = window[k];
              if (val && typeof window.Storage !== 'undefined' && val instanceof window.Storage) {
                window.__theysayDiscordLS = val;
                return val;
              }
            } catch (_) {}
          }
        } catch (_) {}
        try {
          if (document.body || document.head) {
            const f = document.createElement('iframe');
            f.style.display = 'none';
            (document.head || document.body).appendChild(f);
            const ls = f.contentWindow && f.contentWindow.localStorage;
            f.remove();
            if (ls) {
              window.__theysayDiscordLS = ls;
              return ls;
            }
          }
        } catch (_) {}
        return null;
      };

      const origSetItem = Storage.prototype.setItem;
      const origRemoveItem = Storage.prototype.removeItem;
      const origGetItem = Storage.prototype.getItem;

      if (!window.__theysayDiscordGuardInstalled) {
        window.__theysayDiscordGuardInstalled = true;
        Storage.prototype.getItem = function(key) {
          if (this !== window.sessionStorage && !window.__theysayDiscordLS) {
            window.__theysayDiscordLS = this;
          }
          return origGetItem.call(this, key);
        };
        Storage.prototype.setItem = function(key, value) {
          if (this !== window.sessionStorage) {
            window.__theysayDiscordLS = this;
            if (!window.__theysayAllowDiscordTokenClear) {
              if (key === 'token') {
                const strVal = String(value || '').trim();
                if (strVal && strVal !== 'null' && strVal !== '""') {
                  try { origSetItem.call(this, '__theysay_discord_token_backup', strVal); } catch (_) {}
                } else {
                  try {
                    const b = origGetItem.call(this, '__theysay_discord_token_backup');
                    if (b) return;
                  } catch (_) {}
                }
              } else if (key === 'tokens') {
                const strVal = String(value || '').trim();
                if (strVal && strVal !== '{}' && strVal !== 'null') {
                  try { origSetItem.call(this, '__theysay_discord_tokens_backup', strVal); } catch (_) {}
                } else if (strVal === '{}' || strVal === 'null') {
                  try {
                    const b = origGetItem.call(this, '__theysay_discord_tokens_backup');
                    if (b && b !== '{}') return;
                  } catch (_) {}
                }
              }
            }
          }
          return origSetItem.call(this, key, value);
        };
        Storage.prototype.removeItem = function(key) {
          if (this !== window.sessionStorage) {
            window.__theysayDiscordLS = this;
            if (!window.__theysayAllowDiscordTokenClear && (key === 'token' || key === 'tokens')) {
              return;
            }
          }
          return origRemoveItem.call(this, key);
        };
      }

      const ls = findDiscordLS();
      if (!ls || ALLOW_CLEAR) return { ok: false };

      const parseJson = (s) => {
        if (!s) return null;
        try { return JSON.parse(s); } catch (_) { return null; }
      };

      let rawToken = origGetItem.call(ls, 'token');
      let rawTokens = origGetItem.call(ls, 'tokens');
      let rawMa = origGetItem.call(ls, 'MultiAccountStore');

      let tokenVal = parseJson(rawToken);
      if (typeof tokenVal !== 'string' || !tokenVal.trim()) {
        tokenVal = '';
      }

      let tokensObj = parseJson(rawTokens);
      if (!tokenVal && tokensObj && typeof tokensObj === 'object') {
        const uidKey = Object.keys(tokensObj).find(k => /^\\d{15,22}$/.test(k) && typeof tokensObj[k] === 'string' && tokensObj[k]);
        if (uidKey) {
          tokenVal = tokensObj[uidKey];
          origSetItem.call(ls, 'token', JSON.stringify(tokenVal));
        }
      }

      if (tokenVal) {
        origSetItem.call(ls, '__theysay_discord_token_backup', JSON.stringify(tokenVal));
        if (tokensObj && typeof tokensObj === 'object' && Object.keys(tokensObj).length > 0) {
          origSetItem.call(ls, '__theysay_discord_tokens_backup', JSON.stringify(tokensObj));
        }
        return {
          ok: true,
          captured: true,
          token: tokenVal,
          tokens: tokensObj && typeof tokensObj === 'object' ? tokensObj : null,
          multiAccountStore: parseJson(rawMa)
        };
      }

      if (BACKUP && BACKUP.token) {
        const tokenJson = JSON.stringify(BACKUP.token);
        origSetItem.call(ls, 'token', tokenJson);
        origSetItem.call(ls, '__theysay_discord_token_backup', tokenJson);
        const nextTokens = (BACKUP.tokens && typeof BACKUP.tokens === 'object')
          ? Object.assign({}, BACKUP.tokens)
          : {};
        if (BACKUP.userId && !nextTokens[BACKUP.userId]) {
          nextTokens[BACKUP.userId] = BACKUP.token;
        }
        if (Object.keys(nextTokens).length > 0) {
          const tokensJson = JSON.stringify(nextTokens);
          origSetItem.call(ls, 'tokens', tokensJson);
          origSetItem.call(ls, '__theysay_discord_tokens_backup', tokensJson);
        }
        if (BACKUP.multiAccountStore) {
          const ma = typeof BACKUP.multiAccountStore === 'string'
            ? parseJson(BACKUP.multiAccountStore)
            : BACKUP.multiAccountStore;
          if (ma && ma._state && Array.isArray(ma._state.users)) {
            ma._state.users.forEach(u => { if (u && typeof u === 'object') u.tokenStatus = 2; });
            origSetItem.call(ls, 'MultiAccountStore', JSON.stringify(ma));
          }
        }
        return { ok: true, restored: true };
      }

      return { ok: false };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  })()
  `;
}

ipcMain.on('discord-preload-sync', (event) => {
  event.returnValue = {
    backup: discordAllowTokenClear ? null : getOrRecoverDiscordAuthBackup(),
    allowTokenClear: discordAllowTokenClear
  };
});

ipcMain.on('discord-auth-captured', (event, payload) => {
  if (!discordAllowTokenClear && payload && payload.token) {
    saveDiscordAuthBackup(payload);
  }
});

ipcMain.handle('get-discord-auth-backup', async () => {
  if (discordAllowTokenClear) return null;
  return getOrRecoverDiscordAuthBackup();
});

ipcMain.handle('clear-discord-auth-backup', async () => {
  clearDiscordAuthBackup();
  return { ok: true };
});

ipcMain.handle('verify-and-get-discord-auth-backup', async () => {
  if (discordAllowTokenClear) {
    return { ok: false, hasBackup: false };
  }
  let backup = getOrRecoverDiscordAuthBackup();
  if (!backup || !backup.token) {
    return { ok: false, hasBackup: false };
  }
  const verifyRes = await verifyDiscordTokenOnline(backup.token);
  if (verifyRes.revoked) {
    clearDiscordAuthBackup();
    return { ok: false, revoked: true, hasBackup: false };
  }
  if (verifyRes.user) {
    backup = enrichDiscordBackupWithUser(backup, verifyRes.user);
  }
  return { ok: true, hasBackup: true, backup };
});

ipcMain.handle('check-discord-login-status', async () => {
  if (discordAllowTokenClear) {
    return { loggedIn: false, revoked: false, hasBackup: false };
  }
  let backup = getOrRecoverDiscordAuthBackup();
  if (!backup || !backup.token) {
    return { loggedIn: false, revoked: false, hasBackup: false };
  }
  const verifyRes = await verifyDiscordTokenOnline(backup.token);
  if (verifyRes.revoked) {
    clearDiscordAuthBackup();
    return { loggedIn: false, revoked: true, hasBackup: false };
  }
  if (verifyRes.user) {
    backup = enrichDiscordBackupWithUser(backup, verifyRes.user);
  }
  return { loggedIn: true, revoked: false, hasBackup: true, backup };
});

// Check Twitter login status via persist:x_session cookies
ipcMain.handle('check-login-status', async () => {
  try {
    const xSession = session.fromPartition('persist:x_session');
    const cookies = await xSession.cookies.get({ name: 'auth_token' });
    return cookies.length > 0 && !!cookies[0].value;
  } catch (e) {
    return false;
  }
});

// Open dedicated Twitter login window
ipcMain.on('open-login-window', async () => {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus();
    return;
  }

  const xSession = session.fromPartition('persist:x_session');
  xSession.setUserAgent(CHROME_USER_AGENT);
  let initialAuthToken = '';
  try {
    const cookies = await xSession.cookies.get({ name: 'auth_token' });
    if (cookies.length > 0 && cookies[0].value) {
      initialAuthToken = cookies[0].value;
    }
  } catch (e) {}

  if (!initialAuthToken) {
    try {
      await xSession.clearStorageData({ origin: 'https://accounts.google.com' });
    } catch (_) {}
  }

  loginWindow = new BrowserWindow({
    width: 620,
    height: 750,
    title: initialAuthToken ? t('app.twitterReloginTitle') : t('app.twitterLoginTitle'),
    icon: ICON_PATH,
    parent: mainWindow,
    modal: false,
    webPreferences: {
      partition: 'persist:x_session',
      backgroundThrottling: false,
      disableBlinkFeatures: 'AutomationControlled'
    }
  });

  // If already logged in, open X's logout/switch confirmation page so the window
  // doesn't immediately redirect from /i/flow/login to /home and auto-close.
  // Scraped data in mainWindow's defaultSession localStorage is never touched.
  const targetUrl = initialAuthToken ? 'https://x.com/logout' : 'https://x.com/i/flow/login';
  loginWindow.loadURL(targetUrl);

  let hasClearedOrVisitedLogin = !initialAuthToken;

  const checkTwitterNavigation = async (url) => {
    try {
      const cookies = await xSession.cookies.get({ name: 'auth_token' });
      const currentToken = cookies.length > 0 && cookies[0].value ? cookies[0].value : '';

      if (
        !currentToken ||
        url.includes('/login') ||
        url.includes('/i/flow/login') ||
        url.includes('mode=login')
      ) {
        hasClearedOrVisitedLogin = true;
      }

      if (url.includes('x.com/home') || url === 'https://x.com/' || url === 'https://x.com') {
        if (currentToken && (hasClearedOrVisitedLogin || currentToken !== initialAuthToken)) {
          try {
            xSession.flushStorageData();
          } catch (_) {}
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('login-status-changed', { loggedIn: true });
          }
          setTimeout(() => {
            try {
              xSession.flushStorageData();
            } catch (_) {}
            if (loginWindow && !loginWindow.isDestroyed()) {
              loginWindow.close();
            }
          }, 1000);
        }
      }
    } catch (e) {}
  };

  // Automatically detect successful login or account switch
  loginWindow.webContents.on('did-navigate', (event, url) => checkTwitterNavigation(url));
  loginWindow.webContents.on('did-navigate-in-page', (event, url) => checkTwitterNavigation(url));

  loginWindow.on('closed', async () => {
    loginWindow = null;
    try {
      xSession.flushStorageData();
    } catch (_) {}
    if (mainWindow && !mainWindow.isDestroyed()) {
      const cookies = await xSession.cookies.get({ name: 'auth_token' });
      const loggedIn = cookies.length > 0 && !!cookies[0].value;
      mainWindow.webContents.send('login-status-changed', { loggedIn });
    }
  });
});

// Open dedicated Discord login window.
// Unlike X, Discord keeps its auth token in localStorage rather than a cookie,
// so the only thing the main process can observe is where the app navigates:
// landing on /channels/... means the session is live.
ipcMain.on('open-discord-login-window', async (event, payload = {}) => {
  if (discordLoginWindow && !discordLoginWindow.isDestroyed()) {
    discordLoginWindow.focus();
    return;
  }

  const discordSession = session.fromPartition(DISCORD_PARTITION);
  discordSession.setUserAgent(CHROME_USER_AGENT);
  // If user is already logged in and clicks to switch Discord account, clear only
  // the Discord partition session so /login does not immediately bounce back to /app
  // and close the window. Main window's scraped data cache is never touched.
  if (payload && payload.wasLoggedIn) {
    discordAllowTokenClear = true;
    clearDiscordAuthBackup();
    try {
      await discordSession.clearStorageData({
        storages: ['cookies', 'localstorage', 'sessionstorage']
      });
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('discord-login-status-changed', { loggedIn: false });
      }
    } catch (e) {}
  } else {
    discordAllowTokenClear = false;
  }

  discordLoginWindow = new BrowserWindow({
    width: 900,
    height: 760,
    title: payload && payload.wasLoggedIn ? t('app.discordReloginTitle') : t('app.discordLoginTitle'),
    icon: ICON_PATH,
    parent: mainWindow,
    modal: false,
    webPreferences: {
      partition: DISCORD_PARTITION,
      backgroundThrottling: false,
      disableBlinkFeatures: 'AutomationControlled'
    }
  });

  discordLoginWindow.loadURL('https://discord.com/login');

  let reportedLoggedIn = false;
  let notifiedMainWindow = false;
  const captureLoginTokenFromWindow = async () => {
    try {
      if (discordLoginWindow && !discordLoginWindow.isDestroyed()) {
        const res = await discordLoginWindow.webContents
          .executeJavaScript(buildDiscordRuntimeSyncScript(null, false))
          .catch(() => null);
        if (res && res.captured && res.token) {
          saveDiscordAuthBackup(res);
        }
      }
    } catch (_) {}
  };

  const notifyIfLoggedIn = async (url) => {
    if (url && url.includes('discord.com/login') && discordAllowTokenClear) {
      discordAllowTokenClear = false;
    }
    if (reportedLoggedIn) return;
    if (url.indexOf('discord.com/channels/') < 0 && url.indexOf('discord.com/app') < 0) return;

    discordAllowTokenClear = false;
    reportedLoggedIn = true;
    await captureLoginTokenFromWindow();
    try {
      discordSession.flushStorageData();
    } catch (_) {}
    if (mainWindow && !mainWindow.isDestroyed() && !notifiedMainWindow) {
      notifiedMainWindow = true;
      mainWindow.webContents.send('discord-login-status-changed', { loggedIn: true });
    }
    setTimeout(async () => {
      await captureLoginTokenFromWindow();
      try {
        discordSession.flushStorageData();
      } catch (_) {}
      if (discordLoginWindow && !discordLoginWindow.isDestroyed()) {
        discordLoginWindow.close();
      }
    }, 1500);
  };

  discordLoginWindow.webContents.on('did-navigate', (event, url) => notifyIfLoggedIn(url));
  // Discord is a SPA: after the login POST it routes client-side, which only
  // surfaces as an in-page navigation.
  discordLoginWindow.webContents.on('did-navigate-in-page', (event, url) => notifyIfLoggedIn(url));

  discordLoginWindow.on('closed', () => {
    discordAllowTokenClear = false;
    discordLoginWindow = null;
    try {
      discordSession.flushStorageData();
    } catch (_) {}
    if (mainWindow && !mainWindow.isDestroyed() && reportedLoggedIn && !notifiedMainWindow) {
      notifiedMainWindow = true;
      mainWindow.webContents.send('discord-login-status-changed', { loggedIn: true });
    }
  });
});

// Check Threads login status via persist:threads_session cookies
ipcMain.handle('check-threads-login-status', async () => {
  try {
    const threadsSession = session.fromPartition(THREADS_PARTITION);
    const sessionCookies = await threadsSession.cookies.get({ name: 'sessionid' });
    if (sessionCookies.some(c => c && c.value)) return true;
    const userCookies = await threadsSession.cookies.get({ name: 'ds_user_id' });
    return userCookies.some(c => c && c.value);
  } catch (e) {
    return false;
  }
});

async function fetchUrlPreview(targetUrl, { userAgent = DISCORD_USER_AGENT, timeout = 6500 } = {}) {
  const headers = {
    'user-agent': userAgent,
    'accept-language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    accept: 'text/html,application/xhtml+xml'
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(targetUrl, {
      headers,
      redirect: 'follow',
      signal: controller.signal
    });
    if (!res.ok) return null;
    const resHeaders = {};
    res.headers.forEach((v, k) => {
      resHeaders[k] = v;
    });
    const contentType = String(resHeaders['content-type'] || '').toLowerCase();
    const isBinaryMedia =
      contentType.startsWith('image/') ||
      contentType.startsWith('audio/') ||
      contentType.startsWith('video/') ||
      (contentType.startsWith('application/') &&
        !contentType.includes('xml') &&
        !contentType.includes('xhtml') &&
        !contentType.includes('json'));
    const data = isBinaryMedia ? '' : await res.text();
    if (!resHeaders['content-type']) {
      resHeaders['content-type'] = 'text/html; charset=utf-8';
    }
    return await getPreviewFromContent({
      url: res.url || targetUrl,
      headers: resHeaders,
      data
    });
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function probeTwitterHandle(cleanHandle) {
  if (!/^[A-Za-z0-9_]{1,15}$/.test(cleanHandle)) {
    return { exists: false };
  }
  const endpoints = [
    `https://api.fxtwitter.com/${encodeURIComponent(cleanHandle)}`,
    `https://api.vxtwitter.com/${encodeURIComponent(cleanHandle)}`
  ];
  for (const url of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': DISCORD_USER_AGENT,
          Accept: 'application/json'
        },
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.status === 404) {
        return { exists: false };
      }
      const data = await res.json().catch(() => null);
      if (data && data.code === 200 && data.user) {
        const rawAvatar = data.user.avatar_url || data.user.profile_image_url_https || '';
        return {
          exists: true,
          handle: data.user.screen_name || cleanHandle,
          displayName: data.user.name || cleanHandle,
          avatarUrl: rawAvatar.includes('_normal.') ? rawAvatar.replace('_normal.', '_400x400.') : rawAvatar
        };
      }
      if (data && data.screen_name) {
        const rawAvatar = data.profile_image_url || '';
        return {
          exists: true,
          handle: data.screen_name || cleanHandle,
          displayName: data.name || cleanHandle,
          avatarUrl: rawAvatar.includes('_normal.') ? rawAvatar.replace('_normal.', '_400x400.') : rawAvatar
        };
      }
      if (data && (data.code === 404 || data.error)) {
        return { exists: false };
      }
    } catch (e) {
      clearTimeout(timer);
    }
  }
  return { exists: false };
}

async function probeThreadsHandle(cleanHandle) {
  if (!/^[A-Za-z0-9_.]{1,30}$/.test(cleanHandle)) {
    return { exists: false };
  }
  const targetUrl = `https://www.threads.com/@${encodeURIComponent(cleanHandle.toLowerCase())}`;
  const preview = await fetchUrlPreview(targetUrl, {
    userAgent: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    timeout: 4500
  });
  const rawTitle = String((preview && preview.title) || '').trim();
  const titleParts = rawTitle.match(/^(.+?)\s*[(（]@([A-Za-z0-9_.]+)[)）]/);
  if (titleParts) {
    const rawImg = String((preview && Array.isArray(preview.images) && preview.images[0]) || '');
    const isGenericLogo = rawImg.includes('static.cdninstagram.com/rsrc.php');
    return {
      exists: true,
      handle: titleParts[2].toLowerCase(),
      displayName: titleParts[1].trim(),
      avatarUrl: isGenericLogo ? '' : rawImg
    };
  }
  return { exists: false };
}

ipcMain.handle('probe-handle-platforms', async (event, payload) => {
  const isObj = typeof payload === 'object' && payload !== null;
  const rawHandle = isObj ? payload.handle : payload;
  const threadsOnly = isObj ? Boolean(payload.threadsOnly) : false;
  const cleanHandle = String(rawHandle || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/^threads:\s*@?/i, '');
  if (!cleanHandle) {
    return { twitter: { exists: false }, threads: { exists: false } };
  }
  const [twitter, threads] = await Promise.all([
    threadsOnly ? Promise.resolve({ exists: false }) : probeTwitterHandle(cleanHandle),
    probeThreadsHandle(cleanHandle)
  ]);
  return { twitter, threads };
});

// Open dedicated Threads login window
ipcMain.on('open-threads-login-window', async (event, payload = {}) => {
  if (threadsLoginWindow && !threadsLoginWindow.isDestroyed()) {
    threadsLoginWindow.focus();
    return;
  }

  const threadsSession = session.fromPartition(THREADS_PARTITION);
  threadsSession.setUserAgent(CHROME_USER_AGENT);
  if (payload && payload.wasLoggedIn) {
    try {
      await threadsSession.clearStorageData({
        storages: ['cookies', 'localstorage', 'sessionstorage']
      });
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('threads-login-status-changed', { loggedIn: false });
      }
    } catch (e) {}
  }

  threadsLoginWindow = new BrowserWindow({
    width: 680,
    height: 760,
    title: payload && payload.wasLoggedIn ? t('app.threadsReloginTitle') : t('app.threadsLoginTitle'),
    icon: ICON_PATH,
    parent: mainWindow,
    modal: false,
    webPreferences: {
      partition: THREADS_PARTITION,
      backgroundThrottling: false,
      disableBlinkFeatures: 'AutomationControlled'
    }
  });

  threadsLoginWindow.loadURL(THREADS_LOGIN_URL);

  let reportedLoggedIn = false;
  const checkThreadsNavigation = async (url) => {
    if (reportedLoggedIn) return;
    try {
      const sessionCookies = await threadsSession.cookies.get({ name: 'sessionid' });
      const userCookies = await threadsSession.cookies.get({ name: 'ds_user_id' });
      const hasSession =
        sessionCookies.some(c => c && c.value) || userCookies.some(c => c && c.value);
      const isThreadsHome =
        isUrlHostMatching(url, ['threads.com', 'threads.net']) &&
        !url.includes('/login');

      if (hasSession && isThreadsHome) {
        reportedLoggedIn = true;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('threads-login-status-changed', { loggedIn: true });
        }
        setTimeout(() => {
          if (threadsLoginWindow && !threadsLoginWindow.isDestroyed()) {
            threadsLoginWindow.close();
          }
        }, 1200);
      }
    } catch (e) {}
  };

  threadsLoginWindow.webContents.on('did-navigate', (event, url) => checkThreadsNavigation(url));
  threadsLoginWindow.webContents.on('did-navigate-in-page', (event, url) => checkThreadsNavigation(url));

  threadsLoginWindow.on('closed', async () => {
    threadsLoginWindow = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        const sessionCookies = await threadsSession.cookies.get({ name: 'sessionid' });
        const userCookies = await threadsSession.cookies.get({ name: 'ds_user_id' });
        const loggedIn =
          reportedLoggedIn ||
          sessionCookies.some(c => c && c.value) ||
          userCookies.some(c => c && c.value);
        mainWindow.webContents.send('threads-login-status-changed', { loggedIn });
      } catch (e) {}
    }
  });
});

// Sync active language from renderer process
ipcMain.on('set-language', (event, payload) => {
  const isObj = typeof payload === 'object' && payload !== null;
  const lang = isObj ? payload.lang : payload;
  const persist = isObj ? Boolean(payload.persist) : true;

  if (persist) {
    saveLanguagePreference(lang);
    if (lang === 'en' || lang === 'zh') {
      process.env.THEYSAY_SAVED_LANGUAGE = lang;
    } else {
      delete process.env.THEYSAY_SAVED_LANGUAGE;
    }
    try {
      session.defaultSession.flushStorageData();
    } catch (_) {}
  }

  setActiveLanguageOverride(lang || null);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitle(t('app.windowTitle'));
  }
});

// Export user profile (all settings + all followed accounts/channels) to a JSON file
ipcMain.handle('export-profile', async (event, payload = {}) => {
  try {
    const profileData =
      payload && payload.profileData && typeof payload.profileData === 'object'
        ? payload.profileData
        : payload;
    const dateStr = new Date().toISOString().slice(0, 10);
    const defaultPath = path.join(app.getPath('downloads'), `theysay-profile-${dateStr}.json`);
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: t('app.exportDialogTitle'),
      defaultPath,
      buttonLabel: t('app.exportDialogButton'),
      filters: [{ name: 'JSON Profile', extensions: ['json'] }]
    });
    if (canceled || !filePath) {
      return { ok: false, canceled: true };
    }
    fs.writeFileSync(filePath, JSON.stringify(profileData, null, 2) + '\n', 'utf8');
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Import user profile from a JSON file
ipcMain.handle('import-profile', async () => {
  try {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: t('app.importDialogTitle'),
      buttonLabel: t('app.importDialogButton'),
      properties: ['openFile'],
      filters: [{ name: 'JSON Profile', extensions: ['json'] }]
    });
    if (canceled || !Array.isArray(filePaths) || filePaths.length === 0) {
      return { ok: false, canceled: true };
    }
    const filePath = filePaths[0];
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const profile =
      parsed && parsed.profileData && typeof parsed.profileData === 'object'
        ? parsed.profileData
        : parsed;
    if (!profile || typeof profile !== 'object') {
      return { ok: false, error: t('app.invalidProfileJson') };
    }
    return { ok: true, profile, profileData: profile, filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Show native OS system notification for unmuted channels
ipcMain.on('show-system-notification', (event, payload = {}) => {
  try {
    if (!Notification.isSupported()) return;
    const { title, subtitle, body, slotIndex } = payload;
    if (!title && !body) return;

    const notif = new Notification({
      title: String(title || 'TheySay'),
      subtitle: subtitle ? String(subtitle) : undefined,
      body: String(body || ''),
      silent: false
    });

    activeNotifications.add(notif);

    notif.on('click', () => {
      activeNotifications.delete(notif);
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        if (typeof slotIndex === 'number') {
          mainWindow.webContents.send('notification-clicked', { slotIndex });
        }
      }
    });

    notif.on('close', () => {
      activeNotifications.delete(notif);
    });

    notif.show();
  } catch (err) {
    console.warn('[Notification] Failed to show system notification:', err.message);
  }
});

// Fetch latest US Stock & ETF ticker symbols from live NASDAQ Screener APIs
ipcMain.handle('fetch-online-tickers', async () => {
  try {
    const headers = {
      'User-Agent': DISCORD_USER_AGENT,
      Accept: 'application/json, text/plain, */*'
    };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    const [stocksRes, etfsRes] = await Promise.all([
      fetch('https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&offset=0&download=true', {
        headers,
        signal: controller.signal
      }),
      fetch('https://api.nasdaq.com/api/screener/etf?tableonly=true&limit=10000&offset=0&download=true', {
        headers,
        signal: controller.signal
      })
    ]);
    clearTimeout(timeout);

    const stocksJson = await stocksRes.json();
    const etfsJson = await etfsRes.json();
    const stocks = stocksJson?.data?.rows || stocksJson?.data?.table?.rows || [];
    const etfs = etfsJson?.data?.data?.rows || etfsJson?.data?.rows || [];

    const stopwordsSet = new Set(Array.isArray(tickerData.stopwords) ? tickerData.stopwords : []);
    const dictSet = new Set();
    for (const word of englishWords) {
      if (word.length >= 3 && word.length <= 5) {
        dictSet.add(word.toUpperCase());
      }
    }

    const contextualSet = new Set(Array.isArray(tickerData.contextual) ? tickerData.contextual : []);
    const mergedSet = new Set(Array.isArray(tickerData.unambiguous) ? tickerData.unambiguous : []);
    let newlyAdded = 0;

    for (const row of [...stocks, ...etfs]) {
      const sym = String(row.symbol || '').trim().toUpperCase();
      if (
        /^[A-Z]{3,5}$/.test(sym) &&
        !stopwordsSet.has(sym) &&
        !contextualSet.has(sym) &&
        !dictSet.has(sym)
      ) {
        if (!mergedSet.has(sym)) {
          mergedSet.add(sym);
          newlyAdded++;
        }
      }
    }

    const symbols = Array.from(mergedSet).sort();
    const updatedAt = new Date().toISOString().slice(0, 10);
    tickerData.updatedAt = updatedAt;
    tickerData.unambiguous = symbols;
    addTickerSymbols(symbols);
    setLastSyncedDate(updatedAt);

    try {
      fs.writeFileSync(TICKER_DATA_PATH, JSON.stringify(tickerData, null, 2) + '\n', 'utf8');
    } catch (writeErr) {
      console.warn('[Ticker] Failed to write data/ticker-data.json:', writeErr.message);
    }

    return {
      ok: true,
      symbols,
      newlyAdded,
      updatedAt,
      totalRaw: stocks.length + etfs.length
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.on('flush-storage-data', () => {
  flushAllSessionsStorageData();
});

ipcMain.on('edit-undo', (event) => {
  if (event && event.sender && !event.sender.isDestroyed()) {
    event.sender.undo();
  }
});

ipcMain.on('edit-redo', (event) => {
  if (event && event.sender && !event.sender.isDestroyed()) {
    event.sender.redo();
  }
});

ipcMain.on('set-layout-shortcuts', (event, payload) => {
  if (payload && typeof payload === 'object') {
    layoutUndoShortcut = normalizeShortcut(payload.undoShortcut, DEFAULT_UNDO_SHORTCUT);
    layoutRedoShortcut = normalizeShortcut(payload.redoShortcut, DEFAULT_REDO_SHORTCUT);
  }
  event.returnValue = {
    ok: true,
    undoShortcut: layoutUndoShortcut,
    redoShortcut: layoutRedoShortcut
  };
});

ipcMain.on('set-shortcut-recording', (event, active) => {
  isRecordingShortcut = Boolean(active);
  event.returnValue = { ok: true, active: isRecordingShortcut };
});

ipcMain.on('get-native-theme-sync', (event) => {
  event.returnValue = {
    themeSource: nativeTheme.themeSource,
    shouldUseDarkColors: nativeTheme.shouldUseDarkColors
  };
});

ipcMain.on('set-theme-preference-sync', (event, payload) => {
  const pref = payload && typeof payload === 'object' ? payload.preference : payload;
  const persist = payload && typeof payload === 'object' ? payload.persist !== false : true;
  event.returnValue = applyNativeThemePreference(pref, { persist });
});

ipcMain.on('set-theme-preference', (event, payload) => {
  const pref = payload && typeof payload === 'object' ? payload.preference : payload;
  const persist = payload && typeof payload === 'object' ? payload.persist !== false : true;
  applyNativeThemePreference(pref, { persist });
});

ipcMain.handle('get-native-theme-state', () => ({
  themeSource: nativeTheme.themeSource,
  shouldUseDarkColors: nativeTheme.shouldUseDarkColors
}));

ipcMain.on('set-app-badge', (event, count) => {
  applyAppBadgeCount(Number(count) || 0);
});

ipcMain.handle('get-app-badge-count', () => currentAppBadgeCount);

function sendUpdateStatusToRenderer(statusPayload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('update-status', statusPayload);
    } catch (_) {}
  }
}

ipcMain.handle('get-update-state', () => {
  const state = getLastUpdateState();
  return {
    ok: true,
    ...state,
    currentVersion: APP_VERSION
  };
});

ipcMain.handle('set-mock-update-release', (event, mockData) => {
  setMockReleaseData(mockData || null);
  return { ok: true };
});

ipcMain.handle('check-for-updates', async (event, opts = {}) => {
  return checkForUpdates({
    currentVersion: APP_VERSION,
    platform: (opts && opts.platform) || process.platform,
    arch: (opts && opts.arch) || process.arch,
    env: process.env,
    isPackaged: Boolean(app.isPackaged),
    userAgent: DISCORD_USER_AGENT,
    onStatus: sendUpdateStatusToRenderer
  });
});

ipcMain.handle('download-update', async () => {
  return downloadUpdate({
    app,
    shell,
    isPackaged: Boolean(app.isPackaged),
    userAgent: DISCORD_USER_AGENT,
    onStatus: sendUpdateStatusToRenderer
  });
});

ipcMain.handle('apply-downloaded-update', async () => {
  return applyDownloadedUpdate({
    app,
    shell,
    onStatus: sendUpdateStatusToRenderer
  });
});

const mainUrlTitleCache = new LRUCache({ max: 1000 });

function formatTwitterStatusTitle(tweetData) {
  if (!tweetData || typeof tweetData !== 'object') return '';
  const authorName = String(tweetData.authorName || '').replace(/[\r\n\t]+/g, ' ').trim();
  const authorHandle = String(tweetData.authorHandle || '').replace(/^@+/, '').trim();
  const rawText = String(tweetData.text || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const chars = Array.from(rawText);
  const snippet = chars.length > 100 ? `${chars.slice(0, 100).join('').trimEnd()}…` : rawText;
  const authorLabel = authorName
    ? (authorHandle ? `${authorName} (@${authorHandle})` : authorName)
    : (authorHandle ? `@${authorHandle}` : '');
  if (authorLabel && snippet) return `${authorLabel}: ${snippet}`;
  if (snippet) return snippet;
  if (authorLabel) return `${authorLabel} / X`;
  return '';
}

ipcMain.handle('fetch-url-title', async (event, rawUrl) => {
  try {
    const cleanInput = String(rawUrl || '').trim();
    if (!cleanInput) return { ok: false, url: cleanInput, title: '' };
    const targetUrl = /^https?:\/\//i.test(cleanInput) ? cleanInput : `https://${cleanInput}`;

    if (mainUrlTitleCache.has(targetUrl)) {
      const cachedTitle = cleanUrlTitleString(mainUrlTitleCache.get(targetUrl), targetUrl);
      if (cachedTitle) {
        return { ok: true, url: cleanInput, title: cachedTitle };
      }
      mainUrlTitleCache.delete(targetUrl);
    }

    const directStatusId = extractTwitterStatusId(targetUrl);
    let finalUrl = targetUrl;
    let title = '';

    if (directStatusId) {
      const tweetData = await fetchFullTweetData(directStatusId).catch(() => null);
      title = cleanUrlTitleString(formatTwitterStatusTitle(tweetData), targetUrl);
    }

    if (!title) {
      const preview = await fetchUrlPreview(targetUrl, {
        userAgent: DISCORD_USER_AGENT,
        timeout: 6500
      });
      finalUrl = (preview && preview.url) || targetUrl;
      title = cleanUrlTitleString((preview && preview.title) || '', finalUrl);

      const redirectedStatusId = !directStatusId ? extractTwitterStatusId(finalUrl) : '';
      if (redirectedStatusId && (!title || isGenericTwitterTitle(title, finalUrl))) {
        const tweetData = await fetchFullTweetData(redirectedStatusId).catch(() => null);
        const tweetTitle = cleanUrlTitleString(formatTwitterStatusTitle(tweetData), finalUrl);
        if (tweetTitle) {
          title = tweetTitle;
        }
      }
    }

    if (title) {
      mainUrlTitleCache.set(targetUrl, title);
      if (finalUrl && finalUrl !== targetUrl) {
        mainUrlTitleCache.set(finalUrl, title);
      }
      return { ok: true, url: cleanInput, finalUrl, title };
    }

    return { ok: false, url: cleanInput, title: '' };
  } catch (err) {
    return { ok: false, url: String(rawUrl || ''), title: '', error: err.message };
  }
});

app.whenReady().then(() => {
  // Recover any Discord token from LevelDB if not already backed up in preferencesStore
  getOrRecoverDiscordAuthBackup();

  // Ensure background webviews (especially Discord client) are never throttled,
  // cannot override the host app's Dock / taskbar unread badge, never lose
  // Discord localStorage tokens due to Discord's DevTools dimension check,
  // and always use a consistent runtime-matched Chrome User-Agent across
  // login windows, OAuth child popups, and background webviews.
  app.on('web-contents-created', (event, contents) => {
    contents.setBackgroundThrottling(false);
    contents.on('will-attach-webview', (waEvent, webPreferences) => {
      webPreferences.disableBlinkFeatures = 'AutomationControlled';
    });
    const onGuestPageEvent = () => {
      try {
        if (!contents.isDestroyed()) {
          contents.executeJavaScript(DISABLE_WEB_BADGING_SCRIPT).catch(() => {});
          const url = typeof contents.getURL === 'function' ? contents.getURL() : '';
          if (isUrlHostMatching(url, 'discord.com')) {
            const backup = discordAllowTokenClear ? null : getOrRecoverDiscordAuthBackup();
            contents
              .executeJavaScript(buildDiscordRuntimeSyncScript(backup, discordAllowTokenClear))
              .then((res) => {
                if (res && res.captured && res.token && !discordAllowTokenClear) {
                  saveDiscordAuthBackup(res);
                }
              })
              .catch(() => {});
          }
        }
      } catch (_) {}
      enforceHostAppBadge();
    };
    contents.on('dom-ready', onGuestPageEvent);
    contents.on('did-finish-load', onGuestPageEvent);
    contents.on('did-navigate', onGuestPageEvent);
    contents.on('did-navigate-in-page', onGuestPageEvent);
    contents.on('page-title-updated', () => enforceHostAppBadge());
  });

  const xSession = session.fromPartition('persist:x_session');
  configureSocialSession(xSession);

  // The Discord & Threads clients run unattended in the background, so silence anything
  // that would try to prompt the user (notifications, mic, camera, ...).
  const discordSession = session.fromPartition(DISCORD_PARTITION);
  discordSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
  discordSession.setPermissionCheckHandler(() => false);
  configureSocialSession(discordSession, [
    { id: 'theysay-discord-preload', filePath: DISCORD_PRELOAD_PATH }
  ]);

  const threadsSession = session.fromPartition(THREADS_PARTITION);
  threadsSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
  threadsSession.setPermissionCheckHandler(() => false);
  configureSocialSession(threadsSession);

  // Optimize & aggressively cache Twitter/X, Threads, and Discord static assets and media locally
  session.defaultSession.webRequest.onHeadersReceived({
    urls: [
      '*://platform.twitter.com/*',
      '*://cdn.syndication.twimg.com/*',
      '*://pbs.twimg.com/*',
      '*://abs.twimg.com/*',
      '*://cdn.discordapp.com/*',
      '*://media.discordapp.net/*',
      '*://*.discordapp.net/*',
      '*://*.cdninstagram.com/*',
      '*://*.fbcdn.net/*'
    ]
  }, (details, callback) => {
    const responseHeaders = Object.assign({}, details.responseHeaders);
    const url = details.url || '';
    if (isUrlHostMatching(url, ['cdninstagram.com', 'fbcdn.net'])) {
      for (const key of Object.keys(responseHeaders)) {
        if (key.toLowerCase() === 'cross-origin-resource-policy') {
          delete responseHeaders[key];
        }
      }
      responseHeaders['cross-origin-resource-policy'] = ['cross-origin'];
    }
    if (url.includes('/embed/') || url.includes('widgets.js') || url.endsWith('.js') || url.endsWith('.css') || url.endsWith('.woff2')) {
      responseHeaders['cache-control'] = ['public, max-age=31536000, immutable'];
    } else if (url.includes('tweet-result')) {
      responseHeaders['cache-control'] = ['public, max-age=86400, stale-while-revalidate=604800'];
    } else if (
      isUrlHostMatching(url, [
        'pbs.twimg.com',
        'discordapp.com',
        'discordapp.net',
        'cdninstagram.com',
        'fbcdn.net'
      ])
    ) {
      responseHeaders['cache-control'] = ['public, max-age=2592000'];
    }
    callback({ responseHeaders });
  });

  // Set macOS dock icon (or keep hidden during background integration tests)
  if (process.platform === 'darwin' && app.dock) {
    if (IS_BACKGROUND_TEST) {
      app.dock.hide();
    } else {
      app.dock.setIcon(ICON_PATH);
    }
  }
  applyAppBadgeCount(0);
  const badgeGuardTimer = setInterval(enforceHostAppBadge, 1500);
  if (badgeGuardTimer && typeof badgeGuardTimer.unref === 'function') {
    badgeGuardTimer.unref();
  }

  if (!process.env.THEYSAY_SYSTEM_LOCALE) {
    try {
      const preferred =
        typeof app.getPreferredSystemLanguages === 'function'
          ? app.getPreferredSystemLanguages()
          : [];
      const osLocale =
        (Array.isArray(preferred) && preferred[0]) ||
        (typeof app.getSystemLocale === 'function' ? app.getSystemLocale() : '') ||
        (typeof app.getLocale === 'function' ? app.getLocale() : '');
      if (osLocale) {
        process.env.THEYSAY_SYSTEM_LOCALE = osLocale;
      }
    } catch (_) {}
  }

  const savedLangPref = loadSavedLanguagePreference();
  if (savedLangPref === 'en' || savedLangPref === 'zh') {
    process.env.THEYSAY_SAVED_LANGUAGE = savedLangPref;
    setActiveLanguageOverride(savedLangPref);
  }

  applyNativeThemePreference(loadSavedThemePreference(), { persist: false });
  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.setBackgroundColor(getWindowCanvasColor());
        mainWindow.webContents.send('system-theme-updated', {
          themeSource: nativeTheme.themeSource,
          shouldUseDarkColors: nativeTheme.shouldUseDarkColors
        });
      } catch (_) {}
    }
  });

  getHistoryDb();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  flushAllSessionsStorageData();
});

app.on('will-quit', () => {
  if (historyDb) {
    try {
      historyDb.close();
    } catch (_) {}
    historyDb = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
