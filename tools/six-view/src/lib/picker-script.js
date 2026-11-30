'use strict';

/**
 * Element picker script generation (pure module - no Electron imports).
 *
 * The picker lets the user click the real button on the real page, so nobody
 * has to read HTML to tell the app where something is. The helpers are shared
 * with the boost scripts.
 */

const { jsLiteral } = require('./autofill');

/**
 * Helpers shared by the generated scripts.
 *
 * `selectorFor` prefers a unique #id, then a [name=], then a class that is
 * unique within the parent, and falls back to a structural nth-of-type path -
 * the same ladder the login detector walks, so selectors stay readable.
 */
const HELPERS = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const visible = (el) => {
    if (!el || !el.getClientRects || el.getClientRects().length === 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  };

  const cssEscape = (value) =>
    window.CSS && CSS.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');

  const isStableId = (id) =>
    typeof id === 'string' && id !== '' && !/^[0-9]/.test(id) && !/[0-9]{4,}/.test(id);

  const stableClasses = (el) =>
    Array.from(el.classList || []).filter(
      (name) => name.length > 1 && !/[0-9]{3,}/.test(name) && !/^(css|sc|jsx)-/.test(name)
    );

  function selectorFor(el, root) {
    if (!el || el.nodeType !== 1) return '';
    const stop = root && root.nodeType === 1 ? root : document.body;

    // Inside a known container, a class that is unique there beats a
    // structural path: it keeps working when the markup around it shifts.
    if (root && root.nodeType === 1) {
      const own = stableClasses(el).find(
        (cls) => root.querySelectorAll('.' + cssEscape(cls)).length === 1
      );
      if (own) return '.' + cssEscape(own);
    }

    const parts = [];
    let node = el;

    while (node && node.nodeType === 1 && node !== stop) {
      if (isStableId(node.id) && document.querySelectorAll('#' + cssEscape(node.id)).length === 1) {
        parts.unshift('#' + cssEscape(node.id));
        return parts.join(' > ');
      }

      const tag = node.tagName.toLowerCase();
      let part = tag;

      const name = node.getAttribute && node.getAttribute('name');
      if (name) {
        part = tag + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
      } else {
        const parent = node.parentElement;
        const classes = stableClasses(node);
        const unique = parent
          ? classes.find(
              (cls) => parent.querySelectorAll(':scope > .' + cssEscape(cls)).length === 1
            )
          : classes[0];
        if (unique) {
          part = tag + '.' + cssEscape(unique);
        } else if (parent) {
          const twins = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
          if (twins.length > 1) part = tag + ':nth-of-type(' + (twins.indexOf(node) + 1) + ')';
        }
      }

      parts.unshift(part);
      node = node.parentElement;
    }

    return parts.join(' > ');
  }

  async function waitFor(selector, timeoutMs, root) {
    if (!selector) return null;
    const scope = root || document;
    const deadline = Date.now() + (timeoutMs || 0);
    for (;;) {
      let found = null;
      try {
        found = scope.querySelector(selector);
      } catch {
        return null;
      }
      if (found && visible(found)) return found;
      if (Date.now() >= deadline) return found && visible(found) ? found : null;
      await sleep(120);
    }
  }

  const textOf = (el) => (el && typeof el.innerText === 'string' ? el.innerText.trim() : '');

  /** Native setter so React/Vue controlled inputs notice the change. */
  function setValue(el, value) {
    if (el.isContentEditable) {
      el.focus();
      el.textContent = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
      return;
    }
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value');
    el.focus();
    if (setter && setter.set) setter.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
`;


/**
 * Overlay that lets the user click the element they mean.
 *
 * Resolves to `{ ok, selector, relative, tag, sample }` on click, or
 * `{ ok: false, reason: 'cancelled' }` on Escape. `sample` is a short excerpt
 * of the element's own text, shown back as a confirmation - it never leaves
 * the user's machine.
 *
 * @param {{label?: string, relativeTo?: string, timeoutMs?: number}} options
 */
function buildPickerScript(options = {}) {
  const label = jsLiteral(options.label || '要素をクリックしてください');
  const relativeTo = jsLiteral(options.relativeTo || '');
  const timeoutMs = jsLiteral(Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 60000);

  return `(async () => {
${HELPERS}
  const LABEL = ${label};
  const RELATIVE_TO = ${relativeTo};
  const TIMEOUT_MS = ${timeoutMs};

  if (window.__sixviewPickerActive) return { ok: false, reason: 'already-picking' };
  window.__sixviewPickerActive = true;

  const box = document.createElement('div');
  box.style.cssText = [
    'position:fixed', 'z-index:2147483647', 'pointer-events:none',
    'border:2px solid #ff2d78', 'background:rgba(255,45,120,0.18)',
    'border-radius:4px', 'transition:all 60ms ease-out',
  ].join(';');

  const hint = document.createElement('div');
  hint.textContent = LABEL + '（Escで中止）';
  hint.style.cssText = [
    'position:fixed', 'z-index:2147483647', 'left:0', 'right:0', 'top:0',
    'padding:8px 12px', 'background:#ff2d78', 'color:#fff', 'pointer-events:none',
    'font:600 13px/1.4 system-ui,sans-serif', 'text-align:center',
  ].join(';');

  document.body.appendChild(box);
  document.body.appendChild(hint);

  let current = null;

  const draw = (el) => {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    box.style.left = rect.left + 'px';
    box.style.top = rect.top + 'px';
    box.style.width = rect.width + 'px';
    box.style.height = rect.height + 'px';
  };

  const onMove = (event) => {
    current = event.target;
    draw(current);
  };

  const cleanup = () => {
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    box.remove();
    hint.remove();
    window.__sixviewPickerActive = false;
  };

  let settle = null;
  const picked = new Promise((resolve) => {
    settle = resolve;
  });

  function onClick(event) {
    event.preventDefault();
    event.stopPropagation();
    const el = event.target;
    let relative = '';
    if (RELATIVE_TO) {
      try {
        const row = el.closest(RELATIVE_TO);
        if (row) relative = selectorFor(el, row);
      } catch { /* an invalid row selector just means no relative form */ }
    }
    cleanup();
    settle({
      ok: true,
      selector: selectorFor(el),
      relative,
      tag: el.tagName.toLowerCase(),
      sample: textOf(el).slice(0, 24),
    });
  }

  function onKey(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    cleanup();
    settle({ ok: false, reason: 'cancelled' });
  }

  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);

  const timer = sleep(TIMEOUT_MS).then(() => {
    if (!window.__sixviewPickerActive) return null;
    cleanup();
    return { ok: false, reason: 'timeout' };
  });

  return Promise.race([picked, timer]);
})();`;
}

module.exports = { HELPERS, buildPickerScript };
