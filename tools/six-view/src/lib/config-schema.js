'use strict';

/**
 * SixView config schema (pure module - no Electron imports).
 *
 * Kept free of Electron so it can be unit tested with plain Node.
 */

/** Panes the window ships with; the count is editable in settings. */
const DEFAULT_PANE_COUNT = 6;
const MIN_PANES = 1;
// Panes beyond what fits on screen live in groups, and only the shown group
// is loaded (see the renderer), so the cap is about the list, not memory.
const MAX_PANES = 50;

/**
 * Columns to use when the layout is left on "auto", chosen so the grid stays
 * close to the window's own proportions (8 panes read best as 4 across, 2 down).
 */
const AUTO_COLUMNS = { 1: 1, 2: 2, 3: 3, 4: 2, 5: 3, 6: 3, 7: 4, 8: 4, 9: 3, 10: 5, 11: 4, 12: 4 };

const CONFIG_VERSION = 1;

/**
 * Panes shown at once. A tab with more than this is split into pages, so
 * sixteen accounts are two screens of eight rather than one wall of sixteen.
 * 0 means "all of them on one screen".
 */
const DEFAULT_PER_PAGE = 8;

/** Sites the tool ships with, in pane order (top row first). */
const DEFAULT_SITE_PRESETS = [
  { id: 'venry', name: 'Venry', url: 'https://mrvenrey.jp/' },
  { id: 'esutama', name: 'えすたま', url: 'https://estama.jp/admin/' },
  { id: 'ekichika', name: 'えきちか', url: 'https://ranking-deli.jp/admin/login' },
  { id: 'este-ranking', name: 'エステランキング', url: 'https://www.esthe-ranking.jp/login/' },
  { id: 'foope', name: 'ふーぺ', url: 'https://www.fuupe.jp/login' },
  { id: 'cti', name: 'CTI', url: 'https://prime-office-board.onrender.com/' },
];

/**
 * Sites offered when adding a pane, so a URL does not have to be retyped.
 * Adding the same preset twice is fine - each pane gets its own session.
 */
const SITE_PRESETS = [
  { key: 'blank', label: '空のパネル', name: '', url: '' },
  { key: 'msns-shop', label: '02 店舗用', name: '02 店舗', url: 'https://m-sns.net/shop/login/' },
  { key: 'msns-cast', label: '02 キャスト用', name: '02 キャスト', url: 'https://m-sns.net/cast/login/' },
  { key: 'x', label: 'X (旧Twitter)', name: 'X', url: 'https://x.com/login' },
  ...DEFAULT_SITE_PRESETS.map((preset) => ({
    key: preset.id,
    label: preset.name,
    name: preset.name,
    url: preset.url,
  })),
];

/**
 * Page sets - the tabs across the top of the window.
 *
 * Picking one points *every* pane at the same page in one click, which is how
 * a wall of panes becomes a wall of X logins without touching any pane's
 * settings. Each pane keeps its own session, so the same page opens as a
 * different account in every tile.
 *
 * The set whose id is `home` is the way back: a blank URL means "each pane's
 * own start page", so it never has to be kept in step with the pane list.
 */
const HOME_PAGE_SET_ID = 'home';
const MAX_PAGE_SETS = 8;

/**
 * Build flavours. One codebase ships as two apps so the six work sites and the
 * wall of 02 accounts stay in separate windows, with separate config and
 * credential stores (each app name gets its own userData directory).
 */
const BRANDS = {
  sixview: {
    id: 'sixview',
    appName: 'SixView',
    sites: DEFAULT_SITE_PRESETS,
    pageSets: [
      { id: HOME_PAGE_SET_ID, name: '6サイト', url: '' },
      { id: 'x', name: 'X', url: 'https://x.com/login' },
    ],
  },
  msns: {
    id: 'msns',
    appName: 'MultiView',
    // The app was first shipped as "02View". The storage name decides where
    // settings live and which keychain entry guards the saved passwords, so it
    // keeps the old name: renaming the app must not lose anyone's logins.
    storageName: '02View',
    pageSets: [
      { id: HOME_PAGE_SET_ID, name: '02', url: '' },
      { id: 'x', name: 'X', url: 'https://x.com/login' },
      { id: 'google', name: 'Google', url: 'https://www.google.com/' },
    ],
    sites: [
      { id: 'msns-shop', name: '02 店舗', url: 'https://m-sns.net/shop/login/' },
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `msns-cast-${i + 1}`,
        name: `02 キャスト${i + 1}`,
        url: 'https://m-sns.net/cast/login/',
      })),
      { id: 'x', name: 'X', url: 'https://x.com/login' },
    ],
  },
};

const DEFAULT_BRAND = 'sixview';

/** Resolve a brand id to its definition, falling back to the default app. */
function getBrand(brandId) {
  return BRANDS[brandId] || BRANDS[DEFAULT_BRAND];
}

/**
 * Pressing the "boost" button for a pane.
 *
 * The site's own cooldown decides when the button is pressable, so this polls
 * and presses whenever it is offered rather than keeping a schedule of its
 * own. `minGapMinutes` is the guard for sites that never grey the button out:
 * without it, a button that always looks ready would be pressed every check.
 */
const DEFAULT_BOOST = {
  enabled: false,
  selector: '',
  checkMinutes: 10,
  minGapMinutes: 60,
  // 0-24 covering the whole day. Equal values also mean "any time".
  fromHour: 0,
  toHour: 24,
};

/**
 * Vault key an older version kept a Telegram bot token under. The Telegram
 * link is gone; the key is only known so a leftover token can be thrown away.
 */
const LEGACY_TELEGRAM_SECRET_ID = '__telegram__';

const DEFAULT_AUTOFILL = {
  // On by default: with no credential saved for a pane nothing happens, so this
  // costs nothing, and saving an ID and password becomes the whole setup.
  enabled: true,
  urlPattern: '',
  usernameSelector: '',
  passwordSelector: '',
  submitSelector: '',
  autoSubmit: false,
  // With only an ID saved, press "next" after typing it, so a two-step sign-in
  // (X) stops at the password screen for a person to finish.
  advanceWithoutPassword: false,
  delayMs: 600,
};

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function toBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  return fallback;
}

/** Zoom overrides: 0 (or anything unusable) means "use the global default". */
function clampZoomOverride(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(2, Math.max(0.25, num));
}

function toTrimmedString(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  return value.trim();
}

/**
 * Slugify an arbitrary label into a filesystem/partition safe id.
 */
function toSiteId(value, index) {
  const slug = toTrimmedString(value)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || `site-${index + 1}`;
}

/**
 * Only http(s) URLs are accepted. Everything else (javascript:, file:, ...)
 * is rejected so a bad config cannot escalate into local file access.
 */
function normalizeUrl(value) {
  const raw = toTrimmedString(value);
  if (!raw) return '';
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function normalizeBoost(raw) {
  const source = isPlainObject(raw) ? raw : {};
  return {
    enabled: toBoolean(source.enabled, DEFAULT_BOOST.enabled),
    selector: toTrimmedString(source.selector, DEFAULT_BOOST.selector),
    // Three minutes is already far more often than any boost comes back.
    checkMinutes: clampNumber(source.checkMinutes, 3, 720, DEFAULT_BOOST.checkMinutes),
    minGapMinutes: clampNumber(source.minGapMinutes, 5, 1440, DEFAULT_BOOST.minGapMinutes),
    fromHour: clampNumber(source.fromHour, 0, 23, DEFAULT_BOOST.fromHour),
    toHour: clampNumber(source.toHour, 1, 24, DEFAULT_BOOST.toHour),
  };
}

function normalizeAutofill(raw) {
  const source = isPlainObject(raw) ? raw : {};
  return {
    enabled: toBoolean(source.enabled, DEFAULT_AUTOFILL.enabled),
    urlPattern: toTrimmedString(source.urlPattern, DEFAULT_AUTOFILL.urlPattern),
    usernameSelector: toTrimmedString(source.usernameSelector, DEFAULT_AUTOFILL.usernameSelector),
    passwordSelector: toTrimmedString(source.passwordSelector, DEFAULT_AUTOFILL.passwordSelector),
    submitSelector: toTrimmedString(source.submitSelector, DEFAULT_AUTOFILL.submitSelector),
    autoSubmit: toBoolean(source.autoSubmit, DEFAULT_AUTOFILL.autoSubmit),
    advanceWithoutPassword: toBoolean(source.advanceWithoutPassword, DEFAULT_AUTOFILL.advanceWithoutPassword),
    delayMs: clampNumber(source.delayMs, 0, 15000, DEFAULT_AUTOFILL.delayMs),
  };
}

/** One tab. A blank URL means "each pane's own start page". */
function normalizePageSet(raw, index, usedIds) {
  const source = isPlainObject(raw) ? raw : {};
  const name = toTrimmedString(source.name) || `ページ ${index + 1}`;
  let id = toSiteId(source.id || name, index);
  while (usedIds.has(id)) {
    id = `${id}-${usedIds.size + 1}`;
  }
  usedIds.add(id);
  return { id, name, url: normalizeUrl(source.url) };
}

/**
 * The tab list, always with a usable "home" tab first.
 *
 * Home is what makes a switch reversible, so it is put back when a config
 * arrives without one, and its URL is forced blank even if something was typed
 * in. Any other tab without a URL would do nothing, so it is dropped.
 */
function normalizePageSets(raw, brandId = DEFAULT_BRAND) {
  const brandSets = getBrand(brandId).pageSets || BRANDS[DEFAULT_BRAND].pageSets;
  const source = Array.isArray(raw) && raw.length > 0 ? raw : brandSets;
  const usedIds = new Set();
  const sets = source
    .slice(0, MAX_PAGE_SETS)
    .map((entry, index) => normalizePageSet(entry, index, usedIds));

  const homeAt = sets.findIndex((set) => set.id === HOME_PAGE_SET_ID);
  const fallback = brandSets.find((set) => set.id === HOME_PAGE_SET_ID) || {
    id: HOME_PAGE_SET_ID,
    name: 'ホーム',
    url: '',
  };
  const home = homeAt === -1 ? { ...fallback } : sets.splice(homeAt, 1)[0];
  home.url = '';

  // Home is added back after the cap, so a long list cannot push it out.
  return [home, ...sets.filter((set) => set.url)].slice(0, MAX_PAGE_SETS);
}

/** Look a tab up by id, falling back to the first one (always home). */
function getPageSet(config, setId) {
  const sets = (config && config.pageSets) || [];
  return sets.find((set) => set.id === setId) || sets[0] || null;
}

/** The tab currently showing. */
function currentPageSet(config) {
  return getPageSet(config, config && config.activePageSet);
}

/** Is this the tab that shows each pane its own page? */
function isHomePageSet(set) {
  return Boolean(set) && (set.id === HOME_PAGE_SET_ID || !set.url);
}

/**
 * Where a pane should point right now: the active tab's page, or its own.
 *
 * A pane with no page of its own stays empty rather than being filled in by a
 * tab - it has never been set up, so there is nothing to come back to.
 */
function resolvePaneUrl(config, site) {
  if (!site || !site.url) return '';
  if (site.keepPage) return site.url;
  const set = currentPageSet(config);
  // No tabs at all (an older config, or a test fixture) means nothing to
  // switch to, so the pane shows its own page.
  if (!set || isHomePageSet(set)) return site.url;
  return set.url;
}

/**
 * Where a pane's login for one tab is kept in the credential vault.
 *
 * The home tab is the pane's own site, so it keeps the pane's own slot. Every
 * other tab gets a slot of its own: the X tab must never be handed the 02
 * password, and nine X accounts need nine separate IDs.
 */
function credentialSlotId(siteId, setId) {
  if (!siteId) return '';
  if (!setId || setId === HOME_PAGE_SET_ID) return siteId;
  return `${siteId}@${setId}`;
}

/**
 * Does this tab open the pane's own site? An X pane on the X tab is still on
 * X, so it keeps its own login instead of needing a second, empty one.
 */
function tabIsOwnSite(site, set) {
  const own = hostOfUrl(site && site.url).replace(/^www\./, '');
  const tab = hostOfUrl(set && set.url).replace(/^www\./, '');
  return Boolean(own && tab) && (own === tab || own.endsWith(`.${tab}`) || tab.endsWith(`.${own}`));
}

/** Every vault slot the config can still use: each pane, on each tab. */
function credentialSlotIds(config) {
  const sites = (config && Array.isArray(config.sites) && config.sites) || [];
  const sets = (config && Array.isArray(config.pageSets) && config.pageSets) || [];
  const ids = [];
  for (const site of sites) {
    ids.push(site.id);
    if (site.keepPage) continue;
    for (const set of sets) {
      if (!isHomePageSet(set) && !tabIsOwnSite(site, set)) ids.push(credentialSlotId(site.id, set.id));
    }
  }
  return ids;
}

/**
 * Should the boost presser stand down?
 *
 * Away from home every pane shows some other site, where that pane's selectors
 * describe nothing - and a stray match could click something real.
 */
function automationPaused(config) {
  const set = currentPageSet(config);
  if (!set) return false;
  return !isHomePageSet(set);
}

/** Is this pane shown in the grid? A closed pane keeps its config and session. */
function isPaneVisible(site) {
  return Boolean(site) && site.enabled !== false;
}

/** A pane whose boost button is on screen and configured to be pressed. */
function boostIsUsable(site) {
  return Boolean(isPaneVisible(site) && site.boost && site.boost.enabled && site.boost.selector);
}

/**
 * Is `hour` inside the window the user chose?
 *
 * Equal bounds mean "any time", and a window that runs past midnight (22 to 6)
 * wraps rather than being read as empty.
 */
function withinHours(hour, fromHour, toHour) {
  const from = Number(fromHour);
  const to = Number(toHour);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return true;
  if (from < to) return hour >= from && hour < to;
  return hour >= from || hour < to;
}

function normalizeSite(raw, index, usedIds) {
  const source = isPlainObject(raw) ? raw : {};
  const preset = DEFAULT_SITE_PRESETS[index] || { id: `site-${index + 1}`, name: `サイト ${index + 1}` };

  const name = toTrimmedString(source.name, preset.name) || preset.name;
  let id = toSiteId(source.id || preset.id || name, index);
  while (usedIds.has(id)) {
    id = `${id}-${usedIds.size + 1}`;
  }
  usedIds.add(id);

  return {
    id,
    name,
    url: normalizeUrl(source.url),
    enabled: toBoolean(source.enabled, true),
    incognito: toBoolean(source.incognito, false),
    // Stays on its own page whichever tab is showing - a code generator or a
    // memo that is needed while every other pane is on X.
    keepPage: toBoolean(source.keepPage, false),
    // '' shows the pane on every tab; a tab id shows it on that tab only (an X
    // account's own pane has no business on the 02 tab). Checked against the
    // real tab list in normalizeConfig.
    onlyTab: toTrimmedString(source.onlyTab).slice(0, 40),
    // A label to filter the grid by, and a note shown on the pane.
    group: toTrimmedString(source.group).slice(0, 30),
    memo: toTrimmedString(source.memo).slice(0, 200),
    zoomFactor: clampZoomOverride(source.zoomFactor),
    userAgent: toTrimmedString(source.userAgent),
    autofill: normalizeAutofill(source.autofill),
    boost: normalizeBoost(source.boost),
  };
}

function createDefaultSites(brandId = DEFAULT_BRAND) {
  const usedIds = new Set();
  return getBrand(brandId).sites.map((preset, index) => normalizeSite(preset, index, usedIds));
}

/**
 * A blank pane to append. `takenIds` keeps the new id distinct from the panes
 * already in the config, which is what keeps two accounts on the same site
 * from sharing a session.
 */
function createSite(takenIds = [], seed = {}) {
  const used = new Set(takenIds);
  let index = used.size;
  while (used.has(`site-${index + 1}`)) index += 1;
  return normalizeSite({ id: `site-${index + 1}`, name: `サイト ${index + 1}`, ...seed }, index, used);
}

/** Copy a pane for a second account: same site and selectors, its own session. */
function duplicateSite(site, takenIds = []) {
  const copy = JSON.parse(JSON.stringify(site));
  copy.name = `${site.name} (2)`;
  delete copy.id;
  const used = new Set(takenIds);
  let suffix = 2;
  while (used.has(`${site.id}-${suffix}`)) suffix += 1;
  copy.id = `${site.id}-${suffix}`;
  return normalizeSite(copy, takenIds.length, used);
}

/**
 * Point an existing pane at a different site.
 *
 * A pane remembers where its login boxes are, where its boost button is, and (in
 * the vault, which the caller clears separately) a password. All of that
 * describes the site the pane used to hold, so carrying it over to a different
 * site would mean typing one site's password into another's login form. Pass
 * `keep: true` only when the pane is being re-pointed within the same site.
 *
 * @returns {{ok: boolean, reason?: string}}
 */
function repointSite(site, { url, name, keep = false } = {}) {
  if (!isPlainObject(site)) return { ok: false, reason: 'unknown-site' };

  const next = normalizeUrl(url);
  if (!next) return { ok: false, reason: 'bad-url' };

  const label = toTrimmedString(name);
  if (label) site.name = label;
  site.url = next;
  site.enabled = true;

  if (!keep) {
    site.autofill = normalizeAutofill(null);
    site.boost = normalizeBoost(null);
  }

  return { ok: true };
}

/** Columns for a pane count, honouring an explicit override. */
function resolveColumns(config) {
  const explicit = config && config.layout ? Number(config.layout.columns) : 0;
  // Closed panes are not in the grid, so they must not shape it either; nor do
  // panes of another tab, or of a group that is not being shown.
  const group = (config && config.activeGroup) || '';
  const onScreen =
    config && Array.isArray(config.sites)
      ? config.sites.filter((site) => paneOnTab(config, site) && (!group || site.group === group)).length
      : 0;
  // A tab split into pages shows one page at a time, so a page shapes the grid.
  const perPage = config && config.layout ? Number(config.layout.perPage) || 0 : 0;
  const count = perPage > 0 ? Math.min(perPage, onScreen) : onScreen;
  if (Number.isFinite(explicit) && explicit >= 1 && explicit <= MAX_PANES) return Math.floor(explicit);
  return AUTO_COLUMNS[count] || Math.ceil(Math.sqrt(Math.max(1, count)));
}

function createDefaultConfig(brandId = DEFAULT_BRAND) {
  return {
    version: CONFIG_VERSION,
    window: { width: 1680, height: 1020, x: null, y: null, maximized: true },
    layout: { columns: 0, perPage: DEFAULT_PER_PAGE },
    startup: { openAtLogin: false },
    defaults: { zoomFactor: 0.67, userAgent: '' },
    pageSets: normalizePageSets(null, brandId),
    activePageSet: HOME_PAGE_SET_ID,
    sites: createDefaultSites(brandId),
  };
}

function normalizeWindow(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const fallback = createDefaultConfig().window;
  const x = Number(source.x);
  const y = Number(source.y);
  return {
    width: Math.round(clampNumber(source.width, 800, 20000, fallback.width)),
    height: Math.round(clampNumber(source.height, 600, 20000, fallback.height)),
    x: Number.isFinite(x) ? Math.round(x) : null,
    y: Number.isFinite(y) ? Math.round(y) : null,
    maximized: toBoolean(source.maximized, fallback.maximized),
  };
}

/**
 * Turn anything loaded from disk into a complete, safe config object.
 * Keeps between MIN_PANES and MAX_PANES panes; a config with no sites at all
 * falls back to the shipped defaults rather than opening an empty window.
 */
function normalizeConfig(raw, brandId = DEFAULT_BRAND) {
  const source = isPlainObject(raw) ? raw : {};
  const rawSites =
    Array.isArray(source.sites) && source.sites.length > 0 ? source.sites : getBrand(brandId).sites;
  const count = Math.min(MAX_PANES, Math.max(MIN_PANES, rawSites.length));
  const usedIds = new Set();
  const sites = [];

  for (let index = 0; index < count; index += 1) {
    sites.push(normalizeSite(rawSites[index], index, usedIds));
  }

  const defaults = isPlainObject(source.defaults) ? source.defaults : {};
  const startup = isPlainObject(source.startup) ? source.startup : {};
  const layout = isPlainObject(source.layout) ? source.layout : {};

  const pageSets = normalizePageSets(source.pageSets, brandId);
  // A tab that was deleted (or never existed) must not leave the window stuck
  // on a page nothing can switch away from.
  const wantedSet = toTrimmedString(source.activePageSet) || HOME_PAGE_SET_ID;
  const activePageSet = pageSets.some((set) => set.id === wantedSet)
    ? wantedSet
    : HOME_PAGE_SET_ID;

  // A pane tied to a tab that was deleted would never be shown again.
  for (const site of sites) {
    if (site.onlyTab && !pageSets.some((set) => set.id === site.onlyTab)) site.onlyTab = '';
  }

  return {
    version: CONFIG_VERSION,
    window: normalizeWindow(source.window),
    layout: {
      columns: clampNumber(Math.floor(Number(layout.columns) || 0), 0, MAX_PANES, 0),
      perPage:
        layout.perPage === undefined || layout.perPage === null
          ? DEFAULT_PER_PAGE
          : clampNumber(Math.floor(Number(layout.perPage) || 0), 0, MAX_PANES, DEFAULT_PER_PAGE),
    },
    startup: { openAtLogin: toBoolean(startup.openAtLogin, false) },
    defaults: {
      zoomFactor: clampNumber(defaults.zoomFactor, 0.25, 2, 0.67),
      userAgent: toTrimmedString(defaults.userAgent),
    },
    xWatch: normalizeXWatch(source.xWatch),
    pageSets,
    activePageSet,
    // '' shows every pane; a group name shows only that group's panes.
    activeGroup: toTrimmedString(source.activeGroup).slice(0, 30),
    sites,
  };
}

const DEFAULT_X_WATCH = { enabled: true, intervalMinutes: 60 };
const X_WATCH_INTERVALS = [30, 60, 180, 360];

/** The X account check: on, and how often. */
function normalizeXWatch(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const interval = Number(source.intervalMinutes);
  return {
    enabled: toBoolean(source.enabled, DEFAULT_X_WATCH.enabled),
    intervalMinutes: X_WATCH_INTERVALS.includes(interval) ? interval : DEFAULT_X_WATCH.intervalMinutes,
  };
}

/** Group names in the order the panes first use them. */
function paneGroups(config) {
  const seen = [];
  for (const site of (config && config.sites) || []) {
    if (site.group && !seen.includes(site.group)) seen.push(site.group);
  }
  return seen;
}

/** Hostname of a URL, or '' when it is not one. */
function hostOfUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Does this URL open X? */
function isXUrl(url) {
  return /(^|\.)(x|twitter)\.com$/.test(hostOfUrl(url));
}

/**
 * Panes that hold an X account: a pane whose own page is X, and - as long as
 * one of the tabs opens X - every pane that follows the tabs onto it. A pane
 * kept on its own page (a code generator), or one that only appears on a tab
 * that is not X, is not an account.
 */
function xAccountSites(config) {
  const sets = (config && config.pageSets) || [];
  const xTabIds = sets.filter((set) => isXUrl(set.url)).map((set) => set.id);
  return ((config && config.sites) || []).filter((site) => {
    if (site.enabled === false || site.keepPage || !site.url) return false;
    if (isXUrl(site.url)) return true;
    if (xTabIds.length === 0) return false;
    return !site.onlyTab || xTabIds.includes(site.onlyTab);
  });
}

/**
 * Is this pane part of the tab that is showing? Closed panes never are; a pane
 * with no tab of its own is on all of them.
 */
function paneOnTab(config, site) {
  if (!isPaneVisible(site)) return false;
  if (!site.onlyTab) return true;
  const set = currentPageSet(config);
  return !set || set.id === site.onlyTab;
}

/** Effective zoom for a pane: per-site override, else the global default. */
function resolveZoomFactor(config, site) {
  if (site && site.zoomFactor > 0) return site.zoomFactor;
  return config.defaults.zoomFactor;
}

/** Effective user agent for a pane, or '' to use Electron's default. */
function resolveUserAgent(config, site) {
  if (site && site.userAgent) return site.userAgent;
  return config.defaults.userAgent;
}

/**
 * Session partition for a pane. Persistent partitions keep cookies between
 * launches (stay logged in); incognito panes get a memory-only partition.
 */
function partitionForSite(site, runId = '') {
  if (site.incognito) {
    return `sixview-private-${site.id}${runId ? `-${runId}` : ''}`;
  }
  return `persist:sixview-${site.id}`;
}

/** Panes in display order, filling each row left to right. */
function paneSlots(config) {
  const columns = resolveColumns(config);
  return config.sites.map((site, index) => ({
    index,
    row: Math.floor(index / columns) + 1,
    column: (index % columns) + 1,
    site,
  }));
}

module.exports = {
  BRANDS,
  HOME_PAGE_SET_ID,
  MAX_PAGE_SETS,
  automationPaused,
  credentialSlotId,
  credentialSlotIds,
  tabIsOwnSite,
  DEFAULT_X_WATCH,
  X_WATCH_INTERVALS,
  normalizeXWatch,
  paneGroups,
  xAccountSites,
  currentPageSet,
  getPageSet,
  isHomePageSet,
  normalizePageSet,
  normalizePageSets,
  resolvePaneUrl,
  LEGACY_TELEGRAM_SECRET_ID,
  DEFAULT_BOOST,
  boostIsUsable,
  withinHours,
  isPaneVisible,
  isXUrl,
  paneOnTab,
  normalizeBoost,
  DEFAULT_BRAND,
  getBrand,
  DEFAULT_PANE_COUNT,
  MIN_PANES,
  MAX_PANES,
  CONFIG_VERSION,
  DEFAULT_PER_PAGE,
  AUTO_COLUMNS,
  DEFAULT_SITE_PRESETS,
  SITE_PRESETS,
  createDefaultConfig,
  createDefaultSites,
  createSite,
  duplicateSite,
  resolveColumns,
  normalizeConfig,
  normalizeSite,
  normalizeUrl,
  partitionForSite,
  repointSite,
  paneSlots,
  resolveUserAgent,
  resolveZoomFactor,
  toSiteId,
};
