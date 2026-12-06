// Helpers both lab screens share.
const TOKEN = new URLSearchParams(location.search).get('t') ?? '';

/** Calls the program behind the window. Throws an Error with the program's own message. */
async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'x-lab-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The program answered ${res.status}`);
  return data;
}

const $ = (id) => document.getElementById(id);

/** Builds an element: el('button', { class: 'tiny', onclick: fn }, 'Copy') */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

let toastTimer;
function toast(message) {
  let t = $('toast');
  if (!t) {
    t = el('div', { id: 'toast', role: 'status' });
    document.body.append(t);
  }
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 5000);
}

/** Copies text; on failure selects `fallback` so Ctrl+C works. Returns true when it was copied. */
async function copyText(text, fallback) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (fallback) {
      const r = document.createRange();
      r.selectNodeContents(fallback);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
    }
    return false;
  }
}

/** An address with a Copy button that says "Copied" for a moment. */
function address(text) {
  const code = el('code', {}, text);
  const btn = el('button', { class: 'tiny copy', type: 'button', title: `Copy ${text}` }, 'Copy');
  const said = el('span', { class: 'sr', role: 'status' });
  let timer;
  btn.addEventListener('click', async () => {
    const ok = await copyText(text, code);
    btn.textContent = ok ? 'Copied' : 'Press Ctrl+C';
    btn.classList.toggle('done', ok);
    said.textContent = ok ? 'Copied' : '';
    clearTimeout(timer);
    timer = setTimeout(() => {
      said.textContent = '';
      btn.textContent = 'Copy';
      btn.classList.remove('done');
    }, 1500);
  });
  return el('span', { class: 'addr' }, code, btn, said);
}

/** One address-with-Copy per place and address, kept across refreshes so "Copied" is not wiped by the next poll. */
const copyables = new Map();
function copyable(where, url) {
  const key = `${where}|${url}`;
  if (!copyables.has(key)) copyables.set(key, address(url));
  return copyables.get(key);
}

/** Runs an action from a button: disables it meanwhile and shows what went wrong. */
async function act(button, fn) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (e) {
    toast(e.message);
  } finally {
    if (button) button.disabled = false;
  }
}

// Theme: Auto (follow Windows), Light or Dark. The same key OpenWITSML itself uses, so the choice is shared
// when both run in one webview profile. The page's <head> applies the stored choice before first paint.
const THEME_KEY = 'openwitsml.theme';
function themeChoice() {
  const forced = new URLSearchParams(location.search).get('theme');
  if (forced === 'light' || forced === 'dark') return forced;
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}
function applyTheme(choice) {
  if (choice === 'light' || choice === 'dark') document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
}
function themeSwitch(host) {
  const buttons = [
    ['system', 'Auto', 'Follow the Windows setting'],
    ['light', 'Light', 'Light theme'],
    ['dark', 'Dark', 'Dark theme'],
  ].map(([value, label, title]) => el('button', { type: 'button', 'data-value': value, title }, label));
  const mark = (choice) => buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.value === choice)));
  for (const b of buttons)
    b.addEventListener('click', () => {
      const choice = b.dataset.value;
      applyTheme(choice);
      try {
        if (choice === 'system') localStorage.removeItem(THEME_KEY);
        else localStorage.setItem(THEME_KEY, choice);
      } catch {
        /* storage blocked: the choice lasts for this window */
      }
      mark(choice);
    });
  mark(themeChoice());
  host.replaceChildren(el('div', { class: 'seg', role: 'group', 'aria-label': 'Theme' }, buttons));
}
applyTheme(themeChoice());
if ($('theme-switch')) themeSwitch($('theme-switch'));
