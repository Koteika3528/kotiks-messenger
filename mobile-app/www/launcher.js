// ═══════════════════════════════════════════════════════
// Kotik's Messenger mobile wrapper — server picker / launcher
//
// On every start, the app immediately (and silently) tries ALL known server
// addresses at once and jumps straight into whichever one answers first —
// no "pick a server" screen in the way. The picker screen only ever shows
// up as a fallback, if none of the known addresses could be reached (bad
// wifi, or the address list is stale) — in which case a warning is shown
// and this same screen lets you add a new address or retry.
//
// Data is stored via the native Capacitor "Preferences" plugin when running
// inside the app, and falls back to localStorage when just opened in a
// regular browser (e.g. for testing).
// ═══════════════════════════════════════════════════════

const STORE_KEY = 'mp_launcher_data_v1';
const CapPrefs = (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Preferences) || null;

// Addresses built into the app, e.g. { name: 'Home', url: 'https://chat.example.com' }.
// Everything else comes from GET /servers of any server the app can reach: the list is
// edited in the admin panel, so a new address does not require a new APK.
const BUILTIN_SERVERS = [];

function defaultData() {
  return {
    servers: BUILTIN_SERVERS.map(s => ({ id: uid(), name: s.name, url: s.url, official: true })),
    lastUsedId: null,
  };
}

async function loadData() {
  try {
    if (CapPrefs) {
      const { value } = await CapPrefs.get({ key: STORE_KEY });
      return value ? JSON.parse(value) : defaultData();
    }
    const raw = localStorage.getItem(STORE_KEY);
    return raw ? JSON.parse(raw) : defaultData();
  } catch {
    return defaultData();
  }
}

async function saveData(data) {
  const raw = JSON.stringify(data);
  if (CapPrefs) {
    await CapPrefs.set({ key: STORE_KEY, value: raw });
  } else {
    localStorage.setItem(STORE_KEY, raw);
  }
}

let state = defaultData();
let connectTimer = null;
// Set once the user bails out of the auto-connect race (via "Изменить
// сервер") so a late-arriving successful response doesn't yank them away
// from the picker they asked for.
let autoConnectCancelled = false;

function uid() {
  return 's_' + Math.random().toString(36).slice(2, 10);
}

function normalizeUrl(raw) {
  let url = raw.trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  // drop a trailing slash so we consistently store "http://host:port"
  return url.replace(/\/+$/, '');
}

function render() {
  const list = document.getElementById('server-list');
  const emptyHint = document.getElementById('empty-hint');

  if (!state.servers.length) {
    list.innerHTML = '';
    emptyHint.style.display = '';
    return;
  }
  emptyHint.style.display = 'none';

  list.innerHTML = state.servers.map(s => `
    <div class="server-row${s.id === state.lastUsedId ? ' is-last-used' : ''}" onclick="connectTo('${s.id}')">
      <div class="server-row-main">
        <div class="server-row-name">${escapeHtml(s.name || s.url)}${s.id === state.lastUsedId ? '<span class="badge">последний</span>' : ''}</div>
        <div class="server-row-url">${escapeHtml(s.url)}</div>
      </div>
      <div class="server-row-del" onclick="event.stopPropagation(); deleteServer('${s.id}')">&times;</div>
    </div>
  `).join('');
}

// ─── Reachability check / official-list fetch ───
// GET /servers is public and unauthenticated on every Kotik's Messenger backend,
// so it doubles as both "is this address alive" and "what's the current
// official server list, according to it".
async function fetchServerList(baseUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(baseUrl.replace(/\/+$/, '') + '/servers', { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.servers) ? data.servers : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Merges a freshly-fetched official server list into local state: renames/
// adds official entries, drops official ones no longer listed, and never
// touches servers the user added themselves by hand.
function mergeOfficialList(fetched) {
  const custom = state.servers.filter(s => !s.official);
  const merged = fetched.map(f => {
    const existing = state.servers.find(s => s.url === f.url);
    return { id: existing ? existing.id : uid(), name: f.name || f.url, url: f.url, official: true };
  });
  state.servers = [...merged, ...custom];
}

// Tries every known server address AT ONCE and resolves with whichever one
// answers first successfully (or null if none of them do, after each has
// had its own 4s timeout to respond).
async function raceConnectAll() {
  if (!state.servers.length) return null;
  return new Promise((resolve) => {
    let settled = false;
    let remaining = state.servers.length;
    state.servers.forEach((server) => {
      fetchServerList(server.url).then((list) => {
        if (settled) return;
        if (list) {
          settled = true;
          resolve({ server, list });
        } else {
          remaining -= 1;
          if (remaining === 0 && !settled) {
            settled = true;
            resolve(null);
          }
        }
      });
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function showAddForm() {
  document.getElementById('add-form').classList.add('show');
  document.getElementById('add-btn').style.display = 'none';
  document.getElementById('f-error').style.display = 'none';
  document.getElementById('f-name').value = '';
  document.getElementById('f-url').value = '';
  setTimeout(() => document.getElementById('f-url').focus(), 50);
}

function hideAddForm() {
  document.getElementById('add-form').classList.remove('show');
  document.getElementById('add-btn').style.display = '';
}

async function saveServer() {
  const nameEl = document.getElementById('f-name');
  const urlEl = document.getElementById('f-url');
  const errEl = document.getElementById('f-error');
  const url = normalizeUrl(urlEl.value);
  if (!url) {
    errEl.textContent = 'Введите адрес сервера';
    errEl.style.display = '';
    return;
  }
  try {
    new URL(url);
  } catch {
    errEl.textContent = 'Похоже, это не похоже на корректный адрес';
    errEl.style.display = '';
    return;
  }
  errEl.style.display = 'none';
  state.servers.push({ id: uid(), name: nameEl.value.trim(), url });
  await saveData(state);
  hideAddForm();
  render();
}

async function deleteServer(id) {
  state.servers = state.servers.filter(s => s.id !== id);
  if (state.lastUsedId === id) state.lastUsedId = null;
  await saveData(state);
  render();
}

// ─── Manual pick (fallback screen) ───
async function connectTo(id) {
  const server = state.servers.find(s => s.id === id);
  if (!server) return;
  autoConnectCancelled = false;
  state.lastUsedId = id;
  await saveData(state);
  render();

  const overlay = document.getElementById('connecting');
  const label = document.getElementById('connecting-label');
  document.getElementById('connect-error').style.display = 'none';
  label.innerHTML = `Подключение к «<b>${escapeHtml(server.name || server.url)}</b>»…`;
  overlay.classList.add('show');

  connectTimer = setTimeout(() => {
    window.location.href = server.url;
  }, 900);
}

function cancelConnect() {
  clearTimeout(connectTimer);
  autoConnectCancelled = true;
  document.getElementById('connecting').classList.remove('show');
}

// ─── Auto-connect-all (the actual startup path) ───
async function runAutoConnect() {
  const result = await raceConnectAll();
  if (autoConnectCancelled) return;

  if (result) {
    mergeOfficialList(result.list);
    const winner = state.servers.find(s => s.url === result.server.url) || result.server;
    state.lastUsedId = winner.id;
    await saveData(state);
    render();
    window.location.href = winner.url;
    return;
  }

  // Nothing answered — show the warning and drop into the manual picker.
  document.getElementById('connecting').classList.remove('show');
  document.getElementById('connect-error').style.display = '';
}

async function retryConnectAll() {
  document.getElementById('connect-error').style.display = 'none';
  autoConnectCancelled = false;
  document.getElementById('connecting-label').textContent = 'Подключение к серверу…';
  document.getElementById('connecting').classList.add('show');
  await runAutoConnect();
}

(async function init() {
  state = await loadData();
  render();
  // The #connecting overlay is already visible by default (see index.html)
  // so there's no flash of the picker before we've had a chance to try
  // connecting automatically.
  await runAutoConnect();
})();
