'use strict';

/**
 * SixView - main process.
 *
 * Opens one window containing a 3 x 2 grid of independent browser panes.
 * Each pane has its own session partition, so six different accounts can be
 * logged in at once without fighting over cookies.
 *
 * Credentials are read here (never in the renderer) and injected straight
 * into the guest page.
 */

const path = require('path');

const { app, BrowserWindow, ipcMain, session, shell, dialog, safeStorage } = require('electron');

const { loadConfig, saveConfig, configPath } = require('./lib/config-store');
const { SecretStore } = require('./lib/secret-store');
const {
  LEGACY_TELEGRAM_SECRET_ID,
  SITE_PRESETS,
  AUTO_COLUMNS,
  credentialSlotId,
  credentialSlotIds,
  currentPageSet,
  isHomePageSet,
  isXUrl,
  tabIsOwnSite,
  getBrand,
  getPageSet,
  normalizeUrl,
  partitionForSite,
  repointSite,
  resolveColumns,
  resolvePaneUrl,
  resolveUserAgent,
  resolveZoomFactor,
} = require('./lib/config-schema');
const { buildAutofillScript, buildDetectScript, loginForTab, shouldAutofill } = require('./lib/autofill');
const { buildBoostDetectScript } = require('./lib/boost-script');
const { buildPickerScript } = require('./lib/picker-script');
const { BoostService } = require('./boost-service');
const { XService } = require('./x-service');
const { buildMenu } = require('./menu');

/**
 * Which app this build is. `extraMetadata.sixviewBrand` is stamped in by the
 * packaging config; the env var is the escape hatch for running the other
 * flavour in development.
 */
const BRAND = getBrand(
  process.env.SIXVIEW_BRAND ||
    (process.argv.includes('--brand-msns') ? 'msns' : '') ||
    require('../package.json').sixviewBrand
);

// Naming the app before it is ready is what gives each flavour its own
// userData directory, so their configs and credential vaults never mix. A
// renamed flavour keeps its first name here (see storageName).
app.setName(BRAND.storageName || BRAND.appName);

const RUN_ID = Date.now().toString(36);
/** Ignore a second auto-login for the same URL within this window. */
const AUTOFILL_DEBOUNCE_MS = 1500;
const ALLOWED_PERMISSIONS = new Set([
  'media',
  'mediaKeySystem',
  'notifications',
  'fullscreen',
  'clipboard-sanitized-write',
  'pointerLock',
]);

/** @type {BrowserWindow|null} */
let mainWindow = null;
/** @type {BrowserWindow|null} */
let settingsWindow = null;

let userDataDir = '';
let config = null;
let configError = null;
/** @type {SecretStore|null} */
let secrets = null;
let boostService = null;
let xService = null;
/** @type {BrowserWindow|null} */
let analyticsWindow = null;

/** siteId -> pane runtime */
const panes = new Map();
/** Electron Session -> siteId (used to identify guest webContents) */
const sessionToSiteId = new Map();

function log(...args) {
  console.log('[SixView]', ...args);
}

function sendToMain(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function sendToAnalytics(channel, payload) {
  if (analyticsWindow && !analyticsWindow.isDestroyed()) {
    analyticsWindow.webContents.send(channel, payload);
  }
}

/** Mirror the "open at login" preference into the OS (macOS / Windows). */
function applyLoginItemSetting() {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return;
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(config.startup.openAtLogin) });
  } catch (err) {
    log(`could not update the login item: ${err.message}`);
  }
}

function getSite(siteId) {
  return config.sites.find((site) => site.id === siteId) || null;
}

// ---------------------------------------------------------------------------
// Pane sessions
// ---------------------------------------------------------------------------

/**
 * Create (or reuse) the Electron session for each pane and remember the
 * mapping so guest webContents can be traced back to their site.
 */
function setupPaneSessions() {
  sessionToSiteId.clear();

  for (const site of config.sites) {
    const partition = partitionForSite(site, RUN_ID);
    const paneSession = session.fromPartition(partition);

    paneSession.setUserAgent(resolveUserAgent(config, site) || app.userAgentFallback);

    paneSession.setPermissionRequestHandler((_contents, permission, callback) => {
      callback(ALLOWED_PERMISSIONS.has(permission));
    });

    sessionToSiteId.set(paneSession, site.id);

    const existing = panes.get(site.id) || {};
    panes.set(site.id, {
      ...existing,
      siteId: site.id,
      partition,
      session: paneSession,
      contents: existing.contents && !existing.contents.isDestroyed() ? existing.contents : null,
      lastAutofillUrl: '',
      lastAutofillAt: 0,
    });
  }
}

/** Attach listeners to a guest webContents once it shows up. */
function registerGuest(contents) {
  const siteId = sessionToSiteId.get(contents.session);
  if (!siteId) return;

  const pane = panes.get(siteId);
  if (!pane) return;
  pane.contents = contents;

  const pushState = (patch) => {
    sendToMain('pane:state', {
      siteId,
      url: contents.isDestroyed() ? '' : contents.getURL(),
      title: contents.isDestroyed() ? '' : contents.getTitle(),
      canGoBack: !contents.isDestroyed() && contents.navigationHistory.canGoBack(),
      canGoForward: !contents.isDestroyed() && contents.navigationHistory.canGoForward(),
      ...patch,
    });
  };

  contents.on('did-start-loading', () => pushState({ loading: true }));
  contents.on('did-stop-loading', () => pushState({ loading: false }));
  contents.on('page-title-updated', () => pushState({}));
  contents.on('did-navigate', () => pushState({}));
  contents.on('did-navigate-in-page', () => pushState({}));

  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
    pushState({ loading: false, error: `${errorDescription} (${validatedURL})` });
  });

  contents.on('did-finish-load', () => {
    contents.setZoomFactor(resolveZoomFactor(config, getSite(siteId)));
    pushState({ loading: false, error: '' });
    void runAutofill(siteId, { auto: true });
  });

  contents.setWindowOpenHandler(({ url }) => {
    if (!/^https?:\/\//i.test(url)) {
      if (/^(mailto|tel|callto|sip|skype):/i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    }
    // Popups (SSO, print previews, CTI dialers) keep the pane's session.
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 1100,
        height: 840,
        autoHideMenuBar: true,
        webPreferences: { nodeIntegration: false, contextIsolation: true },
      },
    };
  });

  contents.on('destroyed', () => {
    if (pane.contents === contents) pane.contents = null;
  });
}

// ---------------------------------------------------------------------------
// Auto login
// ---------------------------------------------------------------------------

/**
 * Fill the login form of a pane.
 * @param {string} siteId
 * @param {{auto?: boolean}} options  auto = triggered by navigation (deduped)
 */
async function runAutofill(siteId, options = {}) {
  const pane = panes.get(siteId);
  const site = getSite(siteId);
  if (!pane || !pane.contents || pane.contents.isDestroyed() || !site) return;

  // A two-step sign-in whose "next" button navigates takes the running script
  // with it, so the password step is finished by a second pass on the page
  // that lands. `secondPass` keeps that to exactly one retry.
  const finishTwoStep = async (result) => {
    if (options.secondPass) return result;
    if (!result || result.twoStep !== true) return result;
    if (result.status !== 'partial') return result;

    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        pane.contents.removeListener('did-stop-loading', done);
        resolve();
      }, 4000);
      pane.contents.once('did-stop-loading', done);
    });

    if (pane.contents.isDestroyed()) return result;
    return runAutofill(siteId, { ...options, auto: false, secondPass: true });
  };

  const url = pane.contents.getURL();
  // On a tab other than home the pane is showing another site, with that
  // tab's own login - never the pane's own.
  const login = loginForTab(site, currentPageSet(config));
  const credentials = secrets ? secrets.get(login.slotId) : null;

  if (options.auto) {
    if (!shouldAutofill(login.site, url, credentials)) return;
    // Debounce repeat loads of the same URL so a single page cannot be typed
    // into twice, while a real reload still re-fills the form.
    const sameUrlJustNow =
      pane.lastAutofillUrl === url && Date.now() - pane.lastAutofillAt < AUTOFILL_DEBOUNCE_MS;
    if (sameUrlJustNow) return;
    pane.lastAutofillUrl = url;
    pane.lastAutofillAt = Date.now();
  } else if (!credentials || !credentials.username) {
    sendToMain('pane:state', { siteId, autofill: 'no-credentials' });
    return;
  }

  try {
    let result = await pane.contents.executeJavaScript(
      buildAutofillScript(login.site.autofill, credentials),
      true
    );
    result = await finishTwoStep(result);
    sendToMain('pane:state', {
      siteId,
      autofill: result && result.status ? result.status : 'unknown',
      autofillSubmitted: Boolean(result && result.submitted),
    });
    return result;
  } catch (err) {
    // A navigation mid-script rejects the call; the page that landed gets the
    // second pass, which is where a navigating two-step sign-in completes.
    const navigated = /destroyed|Script failed to execute|context/i.test(String(err.message));
    if (navigated && !options.secondPass) {
      return finishTwoStep({ status: 'partial', twoStep: true, filled: 1, submitted: false });
    }
    log(`autofill failed for ${siteId}: ${err.message}`);
    sendToMain('pane:state', { siteId, autofill: 'error' });
  }
}

/**
 * Inspect what a pane currently shows and report selectors for its login form,
 * so the settings window can fill them in without the user reading any HTML.
 */
async function detectLoginFields(siteId) {
  const pane = panes.get(siteId);
  if (!pane || !pane.contents || pane.contents.isDestroyed()) {
    return { ok: false, reason: 'pane-not-loaded' };
  }

  try {
    const result = await pane.contents.executeJavaScript(buildDetectScript(), true);
    return result && typeof result === 'object' ? result : { ok: false, reason: 'no-result' };
  } catch (err) {
    log(`login detection failed for ${siteId}: ${err.message}`);
    return { ok: false, reason: 'script-error' };
  }
}

/**
 * Run a read-only detection script in a pane and hand back what it saw.
 *
 * Used by the boost detector. It only reads, so unlike the picker this never
 * brings the window forward and never has to survive a navigation:
 * if the page moves under it, the caller simply gets `script-error` and can
 * run it again.
 */
async function detectInPane(siteId, script, label) {
  const pane = panes.get(siteId);
  if (!pane || !pane.contents || pane.contents.isDestroyed()) {
    return { ok: false, reason: 'pane-not-loaded' };
  }

  try {
    const result = await pane.contents.executeJavaScript(script, true);
    return result && typeof result === 'object' ? result : { ok: false, reason: 'no-result' };
  } catch (err) {
    log(`${label} detection failed for ${siteId}: ${err.message}`);
    return { ok: false, reason: 'script-error' };
  }
}

/** Let the user click the element they mean, inside the real page. */
async function pickInPane(siteId, options = {}) {
  const pane = panes.get(siteId);
  if (!pane || !pane.contents || pane.contents.isDestroyed()) {
    return { ok: false, reason: 'pane-not-loaded' };
  }
  pane.contents.focus();
  try {
    const result = await pane.contents.executeJavaScript(buildPickerScript(options), true);
    return result && typeof result === 'object' ? result : { ok: false, reason: 'no-result' };
  } catch (err) {
    log(`picker failed for ${siteId}: ${err.message}`);
    return { ok: false, reason: 'script-error' };
  }
}

// ---------------------------------------------------------------------------
// Background helpers: the boost presser and the X account check
// ---------------------------------------------------------------------------

function createBoostService() {
  boostService = new BoostService({
    getConfig: () => config,
    getSite: (siteId) => getSite(siteId),
    getContents: (siteId) => {
      const pane = panes.get(siteId);
      return pane && pane.contents && !pane.contents.isDestroyed() ? pane.contents : null;
    },
    onStatus: (status) => sendToMain('boost:status', status),
    log,
  });
  boostService.refresh();
}

/**
 * A window nobody sees, on one pane's own session, for the X account checks.
 * It shares the pane's cookies - that is the point - but never its screen.
 */
function openHiddenWindow(site) {
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 1600,
    webPreferences: {
      partition: partitionForSite(site, RUN_ID),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  win.webContents.setAudioMuted(true);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const userAgent = resolveUserAgent(config, site);
  if (userAgent) win.webContents.setUserAgent(userAgent);
  return {
    contents: win.webContents,
    loadURL: (url) => win.loadURL(url),
    close: () => {
      if (!win.isDestroyed()) win.destroy();
    },
  };
}

function createXService() {
  xService = new XService({
    getConfig: () => config,
    getSite: (siteId) => getSite(siteId),
    openWindow: openHiddenWindow,
    // No X login cookie at all is a logged-out account; no page needs loading
    // to know that.
    hasLoginCookie: async (site) => {
      try {
        const cookies = await session
          .fromPartition(partitionForSite(site, RUN_ID))
          .cookies.get({ url: 'https://x.com', name: 'auth_token' });
        return cookies.length > 0;
      } catch {
        return null;
      }
    },
    onStatus: (status) => {
      sendToMain('x:status', status);
      sendToAnalytics('x:status', status);
    },
    log,
  });
  xService.refresh();
}

// ---------------------------------------------------------------------------
// Pane commands
// ---------------------------------------------------------------------------

const ZOOM_STEPS = [0.3, 0.4, 0.5, 0.6, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

function stepZoom(current, direction) {
  const index = ZOOM_STEPS.findIndex((value) => Math.abs(value - current) < 0.02);
  const base = index === -1 ? ZOOM_STEPS.findIndex((value) => value >= current) : index;
  const next = Math.min(ZOOM_STEPS.length - 1, Math.max(0, (base === -1 ? 8 : base) + direction));
  return ZOOM_STEPS[next];
}

async function runPaneCommand(siteId, command) {
  const pane = panes.get(siteId);
  const site = getSite(siteId);
  if (!pane || !site) return { ok: false, reason: 'unknown-site' };

  const contents = pane.contents && !pane.contents.isDestroyed() ? pane.contents : null;

  switch (command) {
    case 'reload':
      if (contents) {
        pane.lastAutofillUrl = '';
        pane.lastAutofillAt = 0;
        contents.reload();
      }
      return { ok: Boolean(contents) };

    case 'back':
      if (contents && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
      return { ok: true };

    case 'forward':
      if (contents && contents.navigationHistory.canGoForward()) {
        contents.navigationHistory.goForward();
      }
      return { ok: true };

    case 'home': {
      // Under a tab, "top page" means that tab's page - the pane's own page is
      // one tab away, not one button away.
      const home = resolvePaneUrl(config, site);
      if (contents && home) {
        pane.lastAutofillUrl = '';
        pane.lastAutofillAt = 0;
        await contents.loadURL(home);
      }
      return { ok: true };
    }

    case 'login':
      await runAutofill(siteId, { auto: false });
      return { ok: true };

    case 'external':
      if (site.url || (contents && contents.getURL())) {
        await shell.openExternal((contents && contents.getURL()) || site.url);
      }
      return { ok: true };

    case 'devtools':
      if (contents) contents.openDevTools({ mode: 'detach' });
      return { ok: true };

    case 'zoom-in':
    case 'zoom-out':
      if (contents) {
        contents.setZoomFactor(stepZoom(contents.getZoomFactor(), command === 'zoom-in' ? 1 : -1));
      }
      return { ok: true };

    case 'zoom-reset':
      if (contents) contents.setZoomFactor(resolveZoomFactor(config, site));
      return { ok: true };

    case 'focus':
      if (contents) contents.focus();
      return { ok: true };

    default:
      return { ok: false, reason: 'unknown-command' };
  }
}

/** Wipe cookies + storage for a pane (= full logout). */
async function clearPaneSession(siteId) {
  const pane = panes.get(siteId);
  if (!pane) return { ok: false };
  await pane.session.clearStorageData();
  pane.lastAutofillUrl = '';
  pane.lastAutofillAt = 0;
  if (pane.contents && !pane.contents.isDestroyed()) pane.contents.reload();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

function createMainWindow() {
  const bounds = config.window;

  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x === null ? undefined : bounds.x,
    y: bounds.y === null ? undefined : bounds.y,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#12141a',
    title: BRAND.appName,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      spellcheck: false,
    },
  });

  if (bounds.maximized) mainWindow.maximize();

  // Never let a <webview> be created with Node access.
  mainWindow.webContents.on('will-attach-webview', (_event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    params.nodeintegration = 'false';
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('close', persistWindowBounds);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  void mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

function persistWindowBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const normal = mainWindow.getNormalBounds();
    config.window = {
      width: normal.width,
      height: normal.height,
      x: normal.x,
      y: normal.y,
      maximized: mainWindow.isMaximized(),
    };
    config = saveConfig(userDataDir, config, BRAND.id);
  } catch (err) {
    log(`could not save window bounds: ${err.message}`);
  }
}

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 980,
    height: 820,
    minWidth: 720,
    minHeight: 560,
    parent: mainWindow || undefined,
    title: `${BRAND.appName} 設定`,
    backgroundColor: '#12141a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });

  void settingsWindow.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
}

function openAnalyticsWindow() {
  if (analyticsWindow && !analyticsWindow.isDestroyed()) {
    analyticsWindow.focus();
    return;
  }

  analyticsWindow = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    title: `${BRAND.appName} 投稿分析`,
    backgroundColor: '#12141a',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  analyticsWindow.on('closed', () => {
    analyticsWindow = null;
  });

  void analyticsWindow.loadFile(path.join(__dirname, 'renderer', 'analytics.html'));
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

/**
 * What a pane is called on the tab that is showing.
 *
 * On its own tab a pane goes by its own name. On another tab it is a different
 * account - "02 キャスト1" on the X tab is really an X account - so it goes by
 * that account's ID, and the tab reads as one list instead of a mix of names.
 */
function paneLabel(site, handles) {
  const set = currentPageSet(config);
  if (!set || isHomePageSet(set) || site.keepPage || tabIsOwnSite(site, set)) return site.name;

  const savedId = (setId) => {
    const entry = secrets ? secrets.get(credentialSlotId(site.id, setId)) : null;
    return entry && entry.username ? String(entry.username).trim() : '';
  };

  let id = savedId(set.id);
  if (!id && isXUrl(set.url)) {
    // Every X tab (X itself, the developer console) is the same X account.
    for (const other of config.pageSets) {
      if (!id && other.id !== set.id && isXUrl(other.url)) id = savedId(other.id);
    }
    if (!id) id = handles.get(site.id) || '';
  }
  if (!id) return site.name;
  return isXUrl(set.url) && !id.includes('@') ? `@${id}` : id;
}

function bootstrapPayload() {
  const handles = new Map();
  const xStatus = xService ? xService.status() : null;
  for (const account of (xStatus && xStatus.accounts) || []) {
    if (account.handle) handles.set(account.siteId, account.handle);
  }

  return {
    config,
    paneLabels: Object.fromEntries(config.sites.map((site) => [site.id, paneLabel(site, handles)])),
    autoColumns: AUTO_COLUMNS,
    partitions: Object.fromEntries(config.sites.map((site) => [site.id, partitionForSite(site, RUN_ID)])),
    // Where each pane points under the tab that is selected. The renderer
    // builds its panes from this rather than from site.url, so a tab change
    // and a fresh launch land on the same page.
    paneUrls: Object.fromEntries(config.sites.map((site) => [site.id, resolvePaneUrl(config, site)])),
    zoomFactors: Object.fromEntries(config.sites.map((site) => [site.id, resolveZoomFactor(config, site)])),
    columns: resolveColumns(config),
    presets: SITE_PRESETS,
    credentialStatus: secrets ? secrets.status(credentialSlotIds(config)) : {},
    encryptionAvailable: Boolean(secrets && secrets.isAvailable()),
    loginItemSupported: process.platform === 'darwin' || process.platform === 'win32',
    appName: BRAND.appName,
    configPath: configPath(userDataDir),
    configError,
  };
}

function registerIpc() {
  ipcMain.handle('app:bootstrap', () => bootstrapPayload());

  ipcMain.handle('config:save', (_event, incoming) => {
    const previousIds = credentialSlotIds(config);
    config = saveConfig(userDataDir, { ...incoming, window: config.window }, BRAND.id);
    configError = null;

    // A removed pane - or a removed tab - should not leave a login behind in
    // the vault.
    const liveIds = new Set(credentialSlotIds(config));
    for (const id of previousIds) {
      if (!liveIds.has(id) && secrets) secrets.clear(id);
    }

    applyLoginItemSetting();
    setupPaneSessions();
    if (boostService) boostService.refresh();
    if (xService) xService.refresh();
    sendToMain('app:config-changed', bootstrapPayload());
    return bootstrapPayload();
  });

  ipcMain.handle('creds:set', (_event, payload) => {
    if (!secrets || !payload || !payload.siteId) return { ok: false, reason: 'bad-request' };
    if (!secrets.isAvailable()) return { ok: false, reason: 'no-encryption' };
    // Only a pane, or a pane on a tab, that exists - not any key at all.
    if (!credentialSlotIds(config).includes(payload.siteId)) return { ok: false, reason: 'unknown-slot' };
    const ok = secrets.set(payload.siteId, payload.username, payload.password);
    sendToMain('app:config-changed', bootstrapPayload());
    return { ok };
  });

  ipcMain.handle('creds:clear', (_event, payload) => {
    if (!secrets || !payload || !payload.siteId) return { ok: false };
    const ok = secrets.clear(payload.siteId);
    sendToMain('app:config-changed', bootstrapPayload());
    return { ok };
  });

  ipcMain.handle('pane:detect-login', (_event, payload) => {
    if (!payload || !payload.siteId) return { ok: false, reason: 'bad-request' };
    return detectLoginFields(payload.siteId);
  });

  ipcMain.handle('pane:navigate', async (_event, payload) => {
    if (!payload || !payload.siteId) return { ok: false, reason: 'bad-request' };
    const pane = panes.get(payload.siteId);
    if (!pane || !pane.contents || pane.contents.isDestroyed()) {
      return { ok: false, reason: 'pane-not-loaded' };
    }
    // Reuses the config normaliser, so only http(s) is ever loaded.
    const url = normalizeUrl(payload.url);
    if (!url) return { ok: false, reason: 'bad-url' };

    pane.lastAutofillUrl = '';
    pane.lastAutofillAt = 0;
    await pane.contents.loadURL(url);
    return { ok: true, url };
  });

  /**
   * Change what a pane *is*, not just what it shows: its start page, or
   * whether it appears in the grid at all. Closing a pane keeps its settings,
   * its saved credential and its cookies - it only stops taking up a tile.
   */
  ipcMain.handle('pane:update', (_event, payload) => {
    if (!payload || !payload.siteId) return { ok: false, reason: 'bad-request' };
    const site = getSite(payload.siteId);
    if (!site) return { ok: false, reason: 'unknown-site' };

    const patch = payload.patch && typeof payload.patch === 'object' ? payload.patch : {};
    if (typeof patch.url === 'string') {
      const url = normalizeUrl(patch.url);
      if (!url) return { ok: false, reason: 'bad-url' };
      site.url = url;
    }
    if (typeof patch.enabled === 'boolean') site.enabled = patch.enabled;

    config = saveConfig(userDataDir, config, BRAND.id);
    if (boostService) boostService.refresh();
    sendToMain('app:config-changed', bootstrapPayload());
    return { ok: true };
  });

  /**
   * Bring a closed pane back as a *different* site.
   *
   * The chip in the closed bar reopens a pane as it was; this is the other
   * case - the tile is wanted, the site it used to hold is not. Unless the
   * caller asks to keep it, everything that belonged to the old site goes:
   * its saved password, its cookies, its login and boost selectors.
   */
  ipcMain.handle('pane:reopen-as', async (_event, payload) => {
    if (!payload || !payload.siteId) return { ok: false, reason: 'bad-request' };
    const site = getSite(payload.siteId);
    if (!site) return { ok: false, reason: 'unknown-site' };

    const keep = payload.keep === true;
    const result = repointSite(site, { url: payload.url, name: payload.name, keep });
    if (!result.ok) return result;

    if (!keep) {
      if (secrets) secrets.clear(site.id);
      const pane = panes.get(site.id);
      // Closed panes keep their session, so the cookies are still here to clear.
      if (pane && pane.session) {
        try {
          await pane.session.clearStorageData();
        } catch (err) {
          log('reopen-as: could not clear the old session', err);
        }
      }
    }

    config = saveConfig(userDataDir, config, BRAND.id);
    if (boostService) boostService.refresh();
    setupPaneSessions();
    sendToMain('app:config-changed', bootstrapPayload());
    return { ok: true, url: site.url, name: site.name };
  });

  ipcMain.handle('pane:command', (_event, payload) => {
    if (!payload || !payload.siteId) return { ok: false };
    return runPaneCommand(payload.siteId, payload.command);
  });

  /**
   * Swing every pane onto one page at once (the tabs along the top).
   *
   * Only the chosen tab is stored - the panes themselves are not touched, so
   * the way back is always the home tab. The renderer reloads each pane from
   * the new `paneUrls`, which is also what a relaunch reads, so quitting on
   * the X tab comes back on the X tab.
   */
  ipcMain.handle('pages:switch', (_event, payload) => {
    const setId = payload && typeof payload.setId === 'string' ? payload.setId : '';
    const set = getPageSet(config, setId);
    if (!set || set.id !== setId) return { ok: false, reason: 'unknown-set' };

    config.activePageSet = set.id;
    // A group filter belongs to the tab it was chosen on; carried over, it
    // could leave the new tab showing nothing.
    config.activeGroup = '';
    config = saveConfig(userDataDir, config, BRAND.id);

    // A pane about to be pointed somewhere else must not have the page it is
    // leaving counted as "just auto-filled".
    for (const pane of panes.values()) {
      pane.lastAutofillUrl = '';
      pane.lastAutofillAt = 0;
    }

    // Standing the boost presser down (or bringing it back) is part of the switch.
    if (boostService) boostService.refresh();
    sendToMain('app:config-changed', bootstrapPayload());
    return { ok: true, setId: config.activePageSet };
  });

  ipcMain.handle('session:clear', async (_event, payload) => {
    if (!payload || !payload.siteId) return { ok: false };
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const options = {
      type: 'warning',
      buttons: ['キャンセル', 'ログアウトする'],
      defaultId: 0,
      cancelId: 0,
      message: 'このパネルのログイン状態を消去しますか？',
      detail: 'Cookie とサイトデータを削除して再読み込みします。保存済みのID/パスワードは消えません。',
    };
    const choice = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    if (choice.response !== 1) return { ok: false, cancelled: true };
    return clearPaneSession(payload.siteId);
  });

  ipcMain.handle('pane:pick', (_event, payload) => {
    if (!payload || !payload.siteId) return { ok: false, reason: 'bad-request' };
    // Bring the main window forward: the user is about to click inside a pane.
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
    return pickInPane(payload.siteId, {
      label: payload.label || '',
      relativeTo: payload.relativeTo || '',
    });
  });

  ipcMain.handle('boost:detect', (_event, payload) => {
    if (!payload || !payload.siteId) return { ok: false, reason: 'bad-request' };
    return detectInPane(payload.siteId, buildBoostDetectScript(), 'boost');
  });

  /**
   * Press a pane's boost button now, from the settings window. It still
   * refuses a button the page is not offering - "now" skips our own hours
   * window and gap guard, not the site's cooldown.
   */
  ipcMain.handle('boost:press', (_event, payload) => {
    if (!payload || !payload.siteId || !boostService) return { ok: false, reason: 'bad-request' };
    return boostService.check(payload.siteId, { force: true });
  });

  ipcMain.handle('boost:status', () => (boostService ? boostService.status() : null));

  /** Show only one group's panes (or all of them, for ''). */
  ipcMain.handle('groups:switch', (_event, payload) => {
    const group = payload && typeof payload.group === 'string' ? payload.group : '';
    if (group && !config.sites.some((site) => site.group === group)) return { ok: false, reason: 'unknown-group' };
    config.activeGroup = group;
    config = saveConfig(userDataDir, config, BRAND.id);
    sendToMain('app:config-changed', bootstrapPayload());
    return { ok: true, group };
  });

  ipcMain.handle('x:status', () => (xService ? xService.status() : null));
  ipcMain.handle('x:check', (_event, payload) => {
    if (!xService) return { ok: false, reason: 'not-ready' };
    if (payload && payload.siteId) return xService.checkOne(payload.siteId);
    // Checking eight accounts takes a while; progress arrives as x:status.
    void xService.checkAll();
    return { ok: true, started: true };
  });
  ipcMain.handle('x:analyze', (_event, payload) => {
    if (!xService || !payload || !payload.siteId) return { ok: false, reason: 'bad-request' };
    const maxPosts = Math.min(300, Math.max(10, Number(payload.maxPosts) || 100));
    return xService.analyze(payload.siteId, {
      maxPosts,
      onProgress: (progress) => sendToAnalytics('x:progress', progress),
    });
  });
  ipcMain.handle('x:open-post', (_event, payload) => {
    const url = payload && typeof payload.url === 'string' ? payload.url : '';
    if (!/^https:\/\/x\.com\/[A-Za-z0-9_]+\/status\/\d+$/.test(url)) return { ok: false };
    void shell.openExternal(url);
    return { ok: true };
  });
  ipcMain.on('analytics:open', () => openAnalyticsWindow());

  ipcMain.on('settings:open', () => openSettingsWindow());
  ipcMain.on('settings:close', () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close();
  });
  ipcMain.on('panes:reload-all', () => {
    for (const site of config.sites) void runPaneCommand(site.id, 'reload');
  });
  ipcMain.on('panes:login-all', () => {
    for (const site of config.sites) void runPaneCommand(site.id, 'login');
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') registerGuest(contents);
  });

  app.whenReady().then(() => {
    userDataDir = app.getPath('userData');

    const loaded = loadConfig(userDataDir, BRAND.id);
    config = loaded.config;
    configError = loaded.error;
    if (loaded.created) config = saveConfig(userDataDir, config, BRAND.id);

    secrets = new SecretStore(userDataDir, safeStorage);
    // The Telegram link was removed; a bot token it left behind is of no use
    // to anything, so it does not stay in the vault.
    if (secrets.has(LEGACY_TELEGRAM_SECRET_ID)) secrets.clear(LEGACY_TELEGRAM_SECRET_ID);

    applyLoginItemSetting();
    setupPaneSessions();
    createBoostService();
    createXService();
    registerIpc();
    buildMenu({
      appName: BRAND.appName,
      onOpenSettings: openSettingsWindow,
      onReloadAll: () => {
        for (const site of config.sites) void runPaneCommand(site.id, 'reload');
      },
      onLoginAll: () => {
        for (const site of config.sites) void runPaneCommand(site.id, 'login');
      },
      onFocusPane: (index) => {
        const site = config.sites[index];
        if (!site) return;
        void runPaneCommand(site.id, 'focus');
        sendToMain('pane:focus', { siteId: site.id });
      },
      onToggleMaximizePane: () => sendToMain('pane:toggle-maximize', {}),
      getSites: () => config.sites,
    });
    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('before-quit', () => {
    if (boostService) boostService.stop();
    if (xService) xService.stop();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
