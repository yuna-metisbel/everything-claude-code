'use strict';

/**
 * Settings window.
 *
 * Site settings are edited as one config object and saved together.
 * Credentials are written one site at a time through the credential vault and
 * are never read back into this window.
 */

const sitesRoot = document.getElementById('sites');
const siteTemplate = document.getElementById('site-template');
const saveStatus = document.getElementById('save-status');

const MAX_PANES = 50;

let currentConfig = null;
let encryptionAvailable = false;
let credentialStatus = {};
let savedPageSets = [];
let presets = [];
/** Pane cards the user has opened, so a redraw does not fold them shut. */
const openSiteIds = new Set();

/** Sizes offered for a pane's contents, as the percentage people think in. */
const ZOOM_CHOICES = [0.5, 0.6, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5];

function zoomLabel(value) {
  return `${Math.round(value * 100)}%`;
}

/**
 * Fill a size <select>. A value that is not one of the usual steps (typed into
 * an older version of this window) keeps its own entry rather than being
 * silently rounded.
 */
function fillZoomSelect(select, current, inheritLabel) {
  select.textContent = '';
  if (inheritLabel) {
    const option = document.createElement('option');
    option.value = '0';
    option.textContent = inheritLabel;
    select.appendChild(option);
  }
  const values = ZOOM_CHOICES.slice();
  const now = Number(current) || 0;
  if (now > 0 && !values.some((value) => Math.abs(value - now) < 0.001)) values.push(now);
  values.sort((a, b) => a - b);
  for (const value of values) {
    const option = document.createElement('option');
    option.value = String(value);
    option.textContent = value === 1 ? '100%（そのまま）' : zoomLabel(value);
    select.appendChild(option);
  }
  select.value = String(now);
}

/** Does this address open X? */
function isXUrl(url) {
  return /(^|\.)(x|twitter)\.com$/.test(hostOf(url));
}

/** The id of the tab that opens X, or '' when there is none. */
function xTabId() {
  const tab = (currentConfig.pageSets || []).find((set) => isXUrl(set.url));
  return tab ? tab.id : '';
}

/** Tabs a pane can be tied to: the first one, and every one with a page. */
function usableTabs() {
  return (currentConfig.pageSets || []).filter((set, index) => index === 0 || set.url);
}

/** Copy a pane so a second account on the same site gets its own session. */
function duplicateSite(site, takenIds) {
  const copy = JSON.parse(JSON.stringify(site));
  const used = new Set(takenIds);
  let suffix = 2;
  while (used.has(`${site.id}-${suffix}`)) suffix += 1;
  copy.id = `${site.id}-${suffix}`;
  copy.name = `${site.name} (${suffix})`;
  return copy;
}

/** A new pane, optionally seeded from one of the shipped presets. */
function blankSite(takenIds, preset = {}) {
  const used = new Set(takenIds);
  let index = used.size + 1;
  while (used.has(`site-${index}`)) index += 1;
  return {
    id: preset.key && preset.key !== 'blank' ? `${preset.key}-${index}` : `site-${index}`,
    name: preset.name || `サイト ${index}`,
    url: preset.url || '',
    enabled: true,
    incognito: false,
    keepPage: false,
    // An X pane belongs on the X tab; anything else starts on every tab.
    onlyTab: isXUrl(preset.url || '') ? xTabId() : '',
    group: '',
    memo: '',
    zoomFactor: 0,
    userAgent: '',
    autofill: {
      enabled: true,
      urlPattern: '',
      usernameSelector: '',
      passwordSelector: '',
      submitSelector: '',
      autoSubmit: false,
      delayMs: 600,
    },
  };
}

/** Read `a.b.c` out of an object. */
function getPath(object, path) {
  return path.split('.').reduce((acc, key) => (acc === null || acc === undefined ? undefined : acc[key]), object);
}

/** Write `a.b.c` into an object, creating intermediate objects. */
function setPath(object, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  let target = object;
  for (const key of keys) {
    if (typeof target[key] !== 'object' || target[key] === null) target[key] = {};
    target = target[key];
  }
  target[last] = value;
}

function flash(message, isError = false) {
  saveStatus.textContent = message;
  saveStatus.style.color = isError ? '#ff6b6b' : '#8b93a7';
  if (!message) return;
  setTimeout(() => {
    if (saveStatus.textContent === message) saveStatus.textContent = '';
  }, 4000);
}

function readInput(input) {
  if (input.type === 'checkbox') return input.checked;
  if (input.dataset.type === 'number') return Number(input.value) || 0;
  if (input.type === 'number') return input.value === '' ? 0 : Number(input.value);
  return input.value;
}

function writeInput(input, value) {
  if (input.type === 'checkbox') {
    input.checked = Boolean(value);
    return;
  }
  input.value = value === null || value === undefined ? '' : String(value);
}

function renderCredStatus(creds, hasCredential) {
  const status = creds.querySelector('.cred-status');
  status.classList.toggle('is-ok', Boolean(hasCredential) && encryptionAvailable);
  if (!encryptionAvailable) {
    status.textContent = 'この環境では保存できません（Cookie によるログイン保持のみ利用できます）。';
    return;
  }
  status.textContent = hasCredential
    ? '保存済みです。変えるときは、入力して「ログイン情報を保存」を押してください。'
    : 'まだ保存されていません。ID とパスワードを入力して「ログイン情報を保存」を押してください。';
}

const PICK_PROBLEMS = {
  'pane-not-loaded': 'パネルがまだ読み込まれていません。先にその画面を表示してください。',
  cancelled: '中止しました。',
  timeout: '時間切れです。もう一度「指定」を押してください。',
  'already-picking': 'ほかの指定が進行中です。パネルをクリックするか Esc で終わらせてください。',
  'script-error': 'ページを読み取れませんでした。',
  'no-result': 'ページを読み取れませんでした。',
  'bad-request': 'ページを読み取れませんでした。',
};

/**
 * Wire every "指定" button under one section: the user clicks the real element
 * inside the pane and its selector is recorded.
 *
 * Row-relative fields record their selector relative to the row, so the same
 * one selector works for every conversation in the list.
 */
function wirePickerRows(root, site, status) {
  root.querySelectorAll('.pick-row').forEach((rowEl) => {
    const field = rowEl.dataset.pick;
    const input = rowEl.querySelector(`[data-field="${field}"]`);
    const relativeField = rowEl.dataset.relative;

    rowEl.querySelector('[data-action="pick"]').addEventListener('click', async () => {
      const relativeTo = relativeField ? getPath(site, relativeField) || '' : '';
      if (relativeField && !relativeTo) {
        status.textContent = '先に、もとになる場所を指定してください。';
        return;
      }

      status.textContent = 'パネルの中の場所をクリックしてください（Esc で中止）。';
      const picked = await window.sixview.panePick(site.id, rowEl.dataset.label || '', relativeTo);

      if (!picked || !picked.ok) {
        status.textContent = PICK_PROBLEMS[picked && picked.reason] || '指定できませんでした。';
        return;
      }

      // Prefer the row-relative form: an absolute path would only ever match
      // the one conversation that happened to be clicked.
      const selector = relativeField ? picked.relative || picked.selector : picked.selector;
      writeInput(input, selector);
      setPath(site, field, selector);
      status.textContent = picked.sample
        ? `指定しました（${picked.sample}）`
        : '指定しました。';
    });
  });
}

const DETECT_PROBLEMS = {
  'pane-not-loaded': 'パネルがまだ読み込まれていません。先にそのページを表示してください。',
  'not-found': '見つかりませんでした。そのページを表示してから、もう一度押してください。',
  'script-error': 'ページを読み取れませんでした。',
  'no-result': 'ページを読み取れませんでした。',
  'bad-request': 'ページを読み取れませんでした。',
};

const BOOST_PROBLEMS = {
  'not-configured': 'ボタンの場所がまだ指定されていません。',
  'pane-not-loaded': 'パネルがまだ読み込まれていません。',
  'not-found': 'ボタンが見つかりません。指定し直してください。',
  'not-visible': 'ボタンが画面に出ていません。そのページを表示してから試してください。',
  'not-ready': 'まだ押せる状態ではないようです（時間が来ていません）。',
  busy: '確認中です。少し待ってから試してください。',
  'script-error': 'ページを読み取れませんでした。',
  'no-result': 'ページを読み取れませんでした。',
};

function wireBoost(card, site) {
  const root = card.querySelector('[data-section="boost"]');
  const status = root.querySelector('.boost-status');
  wirePickerRows(root, site, status);

  const detectStatus = root.querySelector('.boost-detect-status');
  root.querySelector('[data-action="boost-detect"]').addEventListener('click', async () => {
    detectStatus.textContent = 'さがしています…';
    const found = await window.sixview.boostDetect(site.id);

    if (!found || !found.ok) {
      detectStatus.textContent = DETECT_PROBLEMS[found && found.reason] || '見つかりませんでした。';
      return;
    }

    // This replaces what is there: there is a single boost button, so a fresh
    // reading of the live page is the better value.
    const input = root.querySelector('[data-field="boost.selector"]');
    writeInput(input, found.selector);
    setPath(site, 'boost.selector', found.selector);

    const label = found.text ? `「${found.text}」` : 'ボタン';
    detectStatus.textContent = found.pressable
      ? `${label} を見つけました。「ブーストのボタンを自動で押す」にチェックして保存してください。`
      : `${label} を見つけました（今は押せない状態です）。チェックして保存すれば、押せるようになったときに押します。`;
  });

  root.querySelector('[data-action="boost-test"]').addEventListener('click', async () => {
    if (!site.boost || !site.boost.selector) {
      status.textContent = '先にブーストのボタンを「指定」してください。';
      return;
    }
    status.textContent = '確認中…';
    const result = await window.sixview.boostPress(site.id);

    if (result && result.pressed) {
      status.textContent = result.confirmed
        ? '押しました。'
        : '押しましたが、反映されたかは確認できませんでした。画面を見て確かめてください。';
      return;
    }
    status.textContent = BOOST_PROBLEMS[result && result.reason] || '押せませんでした。';
  });
}

/** Mirrors credentialSlotId in config-schema.js: a pane's login on one tab. */
function tabSlotId(siteId, setId) {
  return `${siteId}@${setId}`;
}

/**
 * Tabs that already exist in the saved config. A tab typed in just now has no
 * login slot until "保存して反映" makes it real, so it gets its rows after that.
 */
function savedTabs() {
  return savedPageSets.filter((set) => set.id !== 'home' && set.url);
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Mirrors tabIsOwnSite in config-schema.js: the tab opens the pane's own site. */
function tabIsOwnSite(site, set) {
  const own = hostOf(site.url);
  const tab = hostOf(set.url);
  return Boolean(own && tab) && (own === tab || own.endsWith(`.${tab}`) || tab.endsWith(`.${own}`));
}

const CIRCLED = '②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';

/** The pane id for an X account, the way config-schema's toSiteId keeps it. */
function paneIdFor(handle) {
  return `x-${handle.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`;
}
const BULK_GROUP_SIZE = 10;

/** IDs from pasted text: one per line, with bullets, @ and spaces stripped. */
function parseHandles(text) {
  const seen = new Set();
  const handles = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const handle = line.replace(/^[\s*・\-•]+/, '').replace(/^@/, '').trim();
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle) || seen.has(handle.toLowerCase())) continue;
    seen.add(handle.toLowerCase());
    handles.push(handle);
  }
  return handles;
}

/** Fill the last X group up to ten, then open the next one: X, X②, X③… */
function nextBulkGroup() {
  const names = ['X', ...Array.from(CIRCLED, (mark) => `X${mark}`)];
  const counts = new Map();
  for (const site of currentConfig.sites) {
    if (names.includes(site.group)) counts.set(site.group, (counts.get(site.group) || 0) + 1);
  }
  // Groups made by an older version started at X②; keep filling those first.
  const started = names.filter((name) => counts.has(name));
  for (const name of started.length > 0 ? names.slice(names.indexOf(started[0])) : names) {
    if ((counts.get(name) || 0) < BULK_GROUP_SIZE) return name;
  }
  return 'X';
}

document.getElementById('bulk-x-add').addEventListener('click', async () => {
  const status = document.getElementById('bulk-x-status');
  const box = document.getElementById('bulk-x-ids');
  const handles = parseHandles(box.value);
  const taken = new Set(currentConfig.sites.map((site) => site.id));
  const fresh = handles.filter((handle) => !taken.has(paneIdFor(handle)));
  if (fresh.length === 0) {
    status.textContent = handles.length ? 'どれもすでに追加されています。' : 'ID を1行に1つずつ入れてください。';
    return;
  }
  if (currentConfig.sites.length + fresh.length > MAX_PANES) {
    status.textContent = `パネルは最大 ${MAX_PANES} 個です（今 ${currentConfig.sites.length} 個、追加 ${fresh.length} 個）。`;
    return;
  }

  for (const handle of fresh) {
    currentConfig.sites.push({
      id: paneIdFor(handle),
      name: `@${handle}`,
      url: 'https://x.com/i/flow/login',
      enabled: true,
      incognito: false,
      keepPage: false,
      onlyTab: xTabId(),
      group: nextBulkGroup(),
      memo: '',
      zoomFactor: 0,
      userAgent: '',
      autofill: { enabled: true, urlPattern: '', usernameSelector: '', passwordSelector: '', submitSelector: '', autoSubmit: false, advanceWithoutPassword: true, delayMs: 800 },
      boost: { enabled: false },
    });
  }

  status.textContent = '追加しています…';
  const saved = await window.sixview.saveConfig(currentConfig);
  if (saved && saved.credentialStatus) credentialStatus = saved.credentialStatus;
  let stored = 0;
  for (const handle of fresh) {
    const result = await window.sixview.setCredentials(paneIdFor(handle), handle, '');
    if (result && result.ok) {
      stored += 1;
      credentialStatus[paneIdFor(handle)] = true;
    }
  }
  box.value = '';
  renderSites();
  const skipped = handles.length - fresh.length;
  status.textContent = `${fresh.length} 個のパネルを追加しました（ID の保存 ${stored} 件${skipped ? `、すでにあった ${skipped} 件は飛ばしました` : ''}）。メイン画面の「X」タブで、パスワードを入れてください。`;
});

/** Hook one ID / password row up to one vault slot. */
function wireCreds(creds, slotId, label, hasCredential) {
  creds.dataset.slot = slotId;
  creds.dataset.label = label;
  const usernameInput = creds.querySelector('[data-cred="username"]');
  const passwordInput = creds.querySelector('[data-cred="password"]');
  usernameInput.value = '';
  passwordInput.value = '';

  if (!encryptionAvailable) {
    usernameInput.disabled = true;
    passwordInput.disabled = true;
  }

  creds.querySelector('[data-cred-action="save"]').addEventListener('click', async () => {
    const username = usernameInput.value;
    const password = passwordInput.value;
    if (!username && !password) {
      flash('ID を入力してください。', true);
      return;
    }
    const ok = await saveCredRow(creds);
    flash(ok ? `${label} のログイン情報を保存しました。` : 'ログイン情報を保存できませんでした。', !ok);
    if (ok) refreshLoginTag(creds);
  });

  creds.querySelector('[data-cred-action="clear"]').addEventListener('click', async () => {
    await window.sixview.clearCredentials(slotId);
    usernameInput.value = '';
    passwordInput.value = '';
    credentialStatus[slotId] = false;
    renderCredStatus(creds, false);
    refreshLoginTag(creds);
    flash(`${label} のログイン情報を消しました。`);
  });

  renderCredStatus(creds, hasCredential);
}

/** Send one row to the vault and clear it. Returns true when it was stored. */
async function saveCredRow(creds) {
  const usernameInput = creds.querySelector('[data-cred="username"]');
  const passwordInput = creds.querySelector('[data-cred="password"]');
  const result = await window.sixview.setCredentials(creds.dataset.slot, usernameInput.value, passwordInput.value);
  if (!result || !result.ok) return false;
  usernameInput.value = '';
  passwordInput.value = '';
  credentialStatus[creds.dataset.slot] = true;
  renderCredStatus(creds, true);
  return true;
}

/**
 * Rows with something typed in that were never sent to the vault. "保存して
 * 反映" stores these too - typing an ID and pressing the big save button is
 * the obvious thing to do, and it used to quietly drop the ID.
 */
function pendingCredRows() {
  return Array.from(sitesRoot.querySelectorAll('.creds[data-slot]')).filter((creds) => {
    const username = creds.querySelector('[data-cred="username"]').value;
    const password = creds.querySelector('[data-cred="password"]').value;
    return Boolean(username || password);
  });
}

/** The name of the tab a pane is tied to, as the summary line says it. */
function tabTagText(site) {
  if (site.keepPage) return 'どのタブでも同じページ';
  if (!site.onlyTab) return 'すべてのタブ';
  const tab = (currentConfig.pageSets || []).find((set) => set.id === site.onlyTab);
  return tab ? `「${tab.name || tab.url}」タブ` : 'すべてのタブ';
}

/** Keep the folded line of a card in step with what is inside it. */
function refreshSummary(card, site) {
  card.querySelector('.site-title').textContent = site.name;
  card.querySelector('.site-tag-tab').textContent = tabTagText(site);
  card.querySelector('.site-tag-closed').hidden = site.enabled !== false;
  const login = card.querySelector('.site-tag-login');
  const saved = Boolean(credentialStatus[site.id]);
  login.textContent = saved ? 'ログイン保存済み' : 'ログイン未登録';
  login.classList.toggle('is-ok', saved);
  login.classList.toggle('is-none', !saved);
}

/** After a login row was saved or cleared, redo its card's summary line. */
function refreshLoginTag(creds) {
  const card = creds.closest('.site');
  const site = card && currentConfig.sites.find((entry) => entry.id === card.dataset.siteId);
  if (site) refreshSummary(card, site);
}

function buildSiteCard(site, index, hasCredential) {
  const fragment = siteTemplate.content.cloneNode(true);
  const card = fragment.querySelector('.site');
  card.dataset.siteId = site.id;
  card.open = openSiteIds.has(site.id);
  card.addEventListener('toggle', () => {
    if (card.open) openSiteIds.add(site.id);
    else openSiteIds.delete(site.id);
  });

  card.querySelector('.site-index').textContent = String(index + 1);

  // Which tab the pane appears on. A tab that was only just typed in has no
  // page yet and is offered once it does.
  const tabSelect = card.querySelector('[data-field="onlyTab"]');
  const everyTab = document.createElement('option');
  everyTab.value = '';
  everyTab.textContent = 'すべてのタブ';
  tabSelect.appendChild(everyTab);
  for (const tab of usableTabs()) {
    const option = document.createElement('option');
    option.value = tab.id;
    option.textContent = `「${tab.name || tab.url}」タブだけ`;
    tabSelect.appendChild(option);
  }
  fillZoomSelect(card.querySelector('[data-field="zoomFactor"]'), site.zoomFactor, '全体と同じ');

  card.querySelector('[data-action="duplicate"]').addEventListener('click', () => {
    if (currentConfig.sites.length >= MAX_PANES) {
      flash(`パネルは最大 ${MAX_PANES} 個までです。`, true);
      return;
    }
    const copy = duplicateSite(site, currentConfig.sites.map((s) => s.id));
    currentConfig.sites.splice(index + 1, 0, copy);
    openSiteIds.add(copy.id);
    renderSites();
    flash('複製しました。表示名を変えて、別アカウントの ID とパスワードを保存してください。');
  });

  card.querySelector('[data-action="remove"]').addEventListener('click', () => {
    if (currentConfig.sites.length <= 1) {
      flash('パネルは 1 つ以上必要です。', true);
      return;
    }
    currentConfig.sites.splice(index, 1);
    renderSites();
    flash(`${site.name} を削除しました。「保存して反映」で確定します（保存済みのログイン情報も消えます）。`);
  });
  refreshSummary(card, site);

  card.querySelectorAll('[data-field]').forEach((input) => {
    writeInput(input, getPath(site, input.dataset.field));
    input.addEventListener('input', () => {
      setPath(site, input.dataset.field, readInput(input));
      refreshSummary(card, site);
    });
  });

  const detectStatus = card.querySelector('.detect-status');
  card.querySelector('[data-action="detect"]').addEventListener('click', async () => {
    detectStatus.textContent = '検出中…';
    const found = await window.sixview.detectLogin(site.id);
    const problems = {
      'pane-not-loaded': 'パネルがまだ読み込まれていません。先にそのサイトを表示してください。',
      'no-password-field': 'パスワード欄が見つかりません。ログイン画面を表示してから試してください。',
      'script-error': 'ページを読み取れませんでした。',
      'no-result': 'ページを読み取れませんでした。',
      'bad-request': 'ページを読み取れませんでした。',
    };

    if (!found || !found.ok) {
      detectStatus.textContent = problems[found && found.reason] || '検出できませんでした。';
      return;
    }

    const fill = (field, value) => {
      if (!value) return false;
      const input = card.querySelector(`[data-field="${field}"]`);
      writeInput(input, value);
      setPath(site, field, value);
      return true;
    };

    fill('autofill.usernameSelector', found.usernameSelector);
    fill('autofill.passwordSelector', found.passwordSelector);
    fill('autofill.submitSelector', found.submitSelector);

    const patternInput = card.querySelector('[data-field="autofill.urlPattern"]');
    if (!patternInput.value && found.path && found.path !== '/') {
      writeInput(patternInput, found.path);
      setPath(site, 'autofill.urlPattern', found.path);
    }

    const enabled = card.querySelector('[data-field="autofill.enabled"]');
    enabled.checked = true;
    setPath(site, 'autofill.enabled', true);

    detectStatus.textContent = found.usernameSelector
      ? '検出しました。ID / パスワードを保存して「保存して反映」を押してください。'
      : 'パスワード欄だけ検出しました。ID 欄のセレクタは手入力してください。';
  });

  wireBoost(card, site);

  const ownCreds = card.querySelector('.creds');
  wireCreds(ownCreds, site.id, site.name, hasCredential);

  // One more login per extra tab: on the X tab this pane is an X account, and
  // that account's ID is kept apart from the pane's own 02 login.
  // A pane tied to one tab is never shown on the others, so it has no login there.
  const loginTabs = savedTabs().filter(
    (tab) => !tabIsOwnSite(site, tab) && (!site.onlyTab || site.onlyTab === tab.id)
  );
  for (const set of site.keepPage ? [] : loginTabs) {
    const tabCreds = ownCreds.cloneNode(true);
    const tabName = set.name || set.url;
    tabCreds.classList.add('creds-tab');
    tabCreds.querySelector('[data-cred="username"]').previousElementSibling.textContent =
      `「${tabName}」タブでのログイン ID`;
    tabCreds.querySelector('[data-cred="password"]').previousElementSibling.textContent =
      `「${tabName}」タブでのパスワード（空欄可）`;
    ownCreds.parentNode.appendChild(tabCreds);
    const slotId = tabSlotId(site.id, set.id);
    wireCreds(tabCreds, slotId, `${site.name}（${tabName}）`, Boolean(credentialStatus[slotId]));
  }
  sitesRoot.appendChild(fragment);
}

/** Redraw the list of pane cards from currentConfig. */
function renderSites() {
  sitesRoot.textContent = '';
  currentConfig.sites.forEach((site, index) => {
    buildSiteCard(site, index, Boolean(credentialStatus[site.id]));
  });
  document.getElementById('pane-count').textContent = `（${currentConfig.sites.length} 個）`;
}

const MAX_PAGE_SETS = 8;

/**
 * The page-switching card: one row per tab.
 *
 * The first tab is the way back to each pane's own page, so its URL box is
 * fixed and it cannot be deleted - without it a switch would be one-way.
 */
function renderPageSets() {
  if (!Array.isArray(currentConfig.pageSets) || currentConfig.pageSets.length === 0) {
    currentConfig.pageSets = [{ id: 'home', name: 'ホーム', url: '' }];
  }

  const rows = document.getElementById('page-set-rows');
  rows.textContent = '';

  currentConfig.pageSets.forEach((set, index) => {
    const isHome = index === 0;

    const row = document.createElement('div');
    row.className = 'page-set-row';

    const order = document.createElement('span');
    order.className = 'page-set-order';
    order.textContent = String(index + 1);
    row.appendChild(order);

    const nameField = document.createElement('label');
    nameField.className = 'field';
    const nameLabel = document.createElement('span');
    nameLabel.textContent = 'タブの名前';
    const name = document.createElement('input');
    name.type = 'text';
    name.value = set.name || '';
    name.placeholder = '例: Google';
    name.addEventListener('input', () => {
      set.name = name.value;
    });
    nameField.append(nameLabel, name);

    const urlField = document.createElement('label');
    urlField.className = 'field grow';
    const urlLabel = document.createElement('span');
    urlLabel.textContent = isHome ? 'このタブで開くページ' : 'このタブで開くページ（URL）';
    const url = document.createElement('input');
    url.type = 'text';
    url.placeholder = 'https://www.google.com/';
    if (isHome) {
      url.value = 'それぞれのパネルの「最初に開くページ」（変えられません）';
      url.disabled = true;
    } else {
      url.value = set.url || '';
      url.addEventListener('input', () => {
        set.url = url.value;
      });
    }
    urlField.append(urlLabel, url);

    row.append(nameField, urlField);

    if (!isHome) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn btn-danger';
      remove.textContent = 'このタブを削除';
      remove.addEventListener('click', () => {
        currentConfig.pageSets.splice(index, 1);
        if (currentConfig.activePageSet === set.id) {
          currentConfig.activePageSet = currentConfig.pageSets[0].id;
        }
        renderPageSets();
      });
      row.appendChild(remove);
    }

    rows.appendChild(row);
  });
}

function render(bootstrap) {
  currentConfig = bootstrap.config;
  encryptionAvailable = bootstrap.encryptionAvailable;
  credentialStatus = bootstrap.credentialStatus || {};
  savedPageSets = JSON.parse(JSON.stringify(bootstrap.config.pageSets || []));
  presets = bootstrap.presets || [];

  const presetSelect = document.getElementById('preset');
  presetSelect.textContent = '';
  for (const preset of presets) {
    const option = document.createElement('option');
    option.value = preset.key;
    option.textContent = preset.label;
    presetSelect.appendChild(option);
  }

  // MultiView and SixView share this window, so the name has to follow the build.
  if (bootstrap.appName) {
    document.querySelectorAll('.brand-name').forEach((el) => {
      el.textContent = bootstrap.appName;
    });
    document.title = `${bootstrap.appName} 設定`;
  }

  document.getElementById('encryption-warning').hidden = encryptionAvailable;
  document.getElementById('config-path').textContent = bootstrap.configPath;
  document.getElementById('config-path').title = bootstrap.configPath;

  const columns = document.getElementById('columns');
  columns.value = String((currentConfig.layout && currentConfig.layout.columns) || 0);
  columns.addEventListener('change', () => {
    if (!currentConfig.layout) currentConfig.layout = {};
    currentConfig.layout.columns = Number(columns.value);
  });

  const perPage = document.getElementById('per-page');
  const perPageNow = Number(currentConfig.layout && currentConfig.layout.perPage) || 0;
  if (!Array.from(perPage.options).some((option) => Number(option.value) === perPageNow)) {
    const option = document.createElement('option');
    option.value = String(perPageNow);
    option.textContent = `${perPageNow} 個`;
    perPage.insertBefore(option, perPage.lastElementChild);
  }
  perPage.value = String(perPageNow);
  perPage.addEventListener('change', () => {
    if (!currentConfig.layout) currentConfig.layout = {};
    currentConfig.layout.perPage = Number(perPage.value);
  });

  const openAtLogin = document.getElementById('open-at-login');
  openAtLogin.checked = Boolean(currentConfig.startup && currentConfig.startup.openAtLogin);
  openAtLogin.disabled = !bootstrap.loginItemSupported;
  document.getElementById('login-item-note').hidden = Boolean(bootstrap.loginItemSupported);
  openAtLogin.addEventListener('change', () => {
    if (!currentConfig.startup) currentConfig.startup = {};
    currentConfig.startup.openAtLogin = openAtLogin.checked;
  });

  const defaultZoom = document.getElementById('default-zoom');
  const defaultUa = document.getElementById('default-ua');
  fillZoomSelect(defaultZoom, currentConfig.defaults.zoomFactor, '');
  writeInput(defaultUa, currentConfig.defaults.userAgent);
  defaultZoom.addEventListener('input', () => {
    currentConfig.defaults.zoomFactor = readInput(defaultZoom);
  });
  defaultUa.addEventListener('input', () => {
    currentConfig.defaults.userAgent = readInput(defaultUa);
  });

  renderPageSets();
  renderXWatch();
  renderSites();
  wireSideNav();
}

/** The X account check card. Plain config, saved with "保存して反映". */
function renderXWatch() {
  if (!currentConfig.xWatch) currentConfig.xWatch = { enabled: true, intervalMinutes: 60 };
  const watch = currentConfig.xWatch;
  const enabled = document.getElementById('xw-enabled');
  const interval = document.getElementById('xw-interval');
  enabled.checked = Boolean(watch.enabled);
  interval.value = String(watch.intervalMinutes || 60);
  enabled.onchange = () => {
    watch.enabled = enabled.checked;
  };
  interval.onchange = () => {
    watch.intervalMinutes = Number(interval.value);
  };
}

/**
 * The list on the left: a click scrolls to the section, and the section in
 * view is the one marked.
 */
function wireSideNav() {
  const scroller = document.querySelector('.scroll');
  const links = Array.from(document.querySelectorAll('.side-link'));
  const sections = links.map((link) => document.querySelector(link.getAttribute('href')));

  const mark = () => {
    const top = scroller.getBoundingClientRect().top + 80;
    let current = 0;
    sections.forEach((section, index) => {
      if (section.getBoundingClientRect().top <= top) current = index;
    });
    links.forEach((link, index) => link.classList.toggle('is-active', index === current));
  };

  links.forEach((link, index) => {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      sections[index].scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
  scroller.addEventListener('scroll', mark, { passive: true });
  mark();
}

document.getElementById('add-page-set').addEventListener('click', () => {
  if (currentConfig.pageSets.length >= MAX_PAGE_SETS) {
    flash(`タブは最大 ${MAX_PAGE_SETS} 個までです。`, true);
    return;
  }
  const taken = new Set(currentConfig.pageSets.map((set) => set.id));
  let id = `tab-${currentConfig.pageSets.length + 1}`;
  while (taken.has(id)) id = `${id}-2`;
  currentConfig.pageSets.push({ id, name: '', url: '' });
  renderPageSets();
});

document.getElementById('add-pane').addEventListener('click', () => {
  if (currentConfig.sites.length >= MAX_PANES) {
    flash(`パネルは最大 ${MAX_PANES} 個までです。`, true);
    return;
  }
  const chosen = presets.find((preset) => preset.key === document.getElementById('preset').value) || {};
  const added = blankSite(currentConfig.sites.map((site) => site.id), chosen);
  currentConfig.sites.push(added);
  openSiteIds.add(added.id);
  renderSites();
  document.getElementById('sites').lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'center' });
});

document.getElementById('save').addEventListener('click', async () => {
  try {
    // Remember what was typed before the cards are redrawn.
    const pending = pendingCredRows().map((creds) => ({
      slot: creds.dataset.slot,
      label: creds.dataset.label,
      username: creds.querySelector('[data-cred="username"]').value,
      password: creds.querySelector('[data-cred="password"]').value,
    }));

    const saved = await window.sixview.saveConfig(currentConfig);
    if (saved && saved.credentialStatus) credentialStatus = saved.credentialStatus;
    // Only the tab list is taken back; the rest of the window keeps editing
    // the same currentConfig object its inputs are bound to.
    if (saved && saved.config) savedPageSets = JSON.parse(JSON.stringify(saved.config.pageSets || []));

    const failed = [];
    for (const entry of pending) {
      const result = await window.sixview.setCredentials(entry.slot, entry.username, entry.password);
      if (result && result.ok) credentialStatus[entry.slot] = true;
      else failed.push(entry.label);
    }

    renderSites();
    if (failed.length > 0) {
      flash(`設定は保存しましたが、次の ID は保存できませんでした: ${failed.join('、')}`, true);
    } else if (pending.length > 0) {
      flash(`保存しました。ID / パスワードも ${pending.length} 件保存しました。`);
    } else {
      flash('保存しました。パネルに反映されます。');
    }
  } catch (err) {
    flash(`保存できませんでした: ${err.message}`, true);
  }
});

document.getElementById('close').addEventListener('click', () => window.sixview.closeSettings());

window.sixview.bootstrap().then(render);
