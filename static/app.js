// ═══════════════════════════════════════════════════════
// Kotik's Messenger — main client
// ═══════════════════════════════════════════════════════

// ─── Theme: AMOLED is the only theme, forced for everyone ───
// (previously a Тёмная/AMOLED toggle stored a choice in localStorage;
// the whole app now always renders in AMOLED — see :root in style.css)

let token = localStorage.getItem('mp_token');
let currentUser = null;
let currentTab = 'video';
let selectedFiles = [];
let uploadQueue = []; // {file, type, status, progress, id, title, artist, album, desc}

// HLS player state
let hls = null;
let currentVideoData = null;
let currentVideoId = null;

// Recommendation list for prev/next navigation
let recommendationList = [];

// Music player state
const musicAudio = new Audio();
let musicQueue = [];
let musicIdx = -1;
// The id of the track actually playing. Highlighting rows by this (instead of
// by index) is what keeps the "playing" marker on the RIGHT track when the
// visible list changes under the player (switching Вся музыка ↔ Моя музыка,
// searching, artist pages) — indexes shift, ids don't.
let currentTrackId = null;
// Set when starting a video auto-paused the music — so we know to resume it
let _musicPausedByVideo = false;

// Chat audio: routed through musicAudio so it survives navigation
let _chatAudioPlayerDiv = null;
let _chatAudioUrl = null;
let musicRepeat = 'off'; // off, one, all
let musicShuffle = false;
let musicPlayerOpen = false;

// Player overlay state
let playerControlsTimeout = null;
let playerControlsVisible = false;

// Mini player state
let miniPlayerActive = false;

const $ = id => document.getElementById(id);

// ═══ Upload hint banners (video/music tabs → "upload it in your profile") ═══
// Dismissal is intentionally kept in memory only (not localStorage): closing
// the banner hides it for the current visit, but it should come back after
// every page reload / fresh login so it stays useful for other sessions.
const _hiddenUploadHints = new Set();
function dismissUploadHint(key) {
  _hiddenUploadHints.add(key);
  $(`${key}-upload-hint`)?.remove();
}
function initUploadHints() {
  ['video', 'music'].forEach(key => {
    if (_hiddenUploadHints.has(key)) $(`${key}-upload-hint`)?.remove();
  });
}

// ═══ Init ═══
document.addEventListener('DOMContentLoaded', async () => {
  injectDynamicStyles();
  createInfoBadge();
  setupEventListeners();
  initUploadHints();

  // Password reset links work without auth
  const hash = location.hash.slice(1) || '';
  if (hash.startsWith('reset/')) {
    handleRoute();
    window.addEventListener('hashchange', handleRoute);
    return;
  }

  if (!token) {
    // Not logged in — show auth modal, block everything else
    showAuthModal('login');
    return;
  }

  $('auth-area').innerHTML = '<div class="user-avatar" style="opacity:.4">...</div>';
  await loadUser();
  renderAuthArea();
  loadVideos();
  loadMusic();
  handleRoute();
  window.addEventListener('hashchange', handleRoute);
  setupSessionResilience();
  connectChatWs();
  requestNotificationPermission();
  registerPushNotifications();
  registerBackButton();
  initMiniPlayerDrag();
  loadUnreadCount();
});

// ═══ Mobile app push notifications (Capacitor + Firebase Cloud Messaging) ═══
// A no-op everywhere except inside the wrapped mobile app — regular browser
// tabs (desktop or mobile) never see window.Capacitor.PushNotifications, so
// this quietly does nothing there.
async function registerPushNotifications() {
  const Push = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.PushNotifications;
  if (!Push) return;
  try {
    let perm = await Push.checkPermissions();
    if (perm.receive !== 'granted') perm = await Push.requestPermissions();
    if (perm.receive !== 'granted') return;

    Push.addListener('registration', async (tok) => {
      try { await api('POST', '/devices/register', { token: tok.value, platform: 'android' }); }
      catch (e) { console.warn('[push] failed to register device token', e); }
    });
    Push.addListener('registrationError', (err) => {
      console.warn('[push] registration error', err);
    });
    // Tapping a push notification while the app is backgrounded/closed —
    // jump straight to the relevant chat, same as clicking the in-app toast.
    Push.addListener('pushNotificationActionPerformed', (action) => {
      const data = action.notification && action.notification.data;
      if (data && data.type === 'chat_message' && data.chat_id) {
        switchTab('chats');
        openChat(data.chat_id);
      }
    });

    await Push.register();
  } catch (e) {
    console.warn('[push] setup failed', e);
  }
}

// ═══ Mobile app hardware back button (Capacitor) ═══
// A no-op everywhere except inside the wrapped mobile app. Without this,
// Android's back button/gesture just falls through to Capacitor's default
// (step back in WebView history, or exit the app) — it has no idea that an
// open image viewer, popup menu, or modal should close first instead.
function registerBackButton() {
  const CapApp = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
  if (!CapApp) return;

  CapApp.addListener('backButton', ({ canGoBack }) => {
    // 1) Fullscreen image viewer — highest priority, covers everything else.
    const lb = document.getElementById('img-lightbox');
    if (lb && lb.classList.contains('open')) {
      closeLightbox();
      return;
    }
    // 2) Small floating menus (attach menu, message context menu, chat
    //    header "..." menu) — these are created/removed rather than
    //    show/hide toggled.
    const floatingMenu = document.getElementById('chat-attach-menu')
      || document.getElementById('msg-ctx-menu')
      || document.getElementById('chat-header-menu');
    if (floatingMenu) {
      floatingMenu.remove();
      return;
    }
    // 3) Any open modal — every modal in this app uses an id ending in
    //    "-modal" and a "show" class.
    const openModal = document.querySelector('[id$="-modal"].show');
    if (openModal) {
      openModal.classList.remove('show');
      return;
    }
    // 4) Nothing to close — fall back to the platform default ourselves,
    //    since registering our own listener replaces that default.
    if (canGoBack) {
      window.history.back();
    } else {
      CapApp.exitApp();
    }
  });
}

// ═══ Routing ═══
function handleRoute() {
  const hash = location.hash.slice(1) || '';
  if (hash.startsWith('reset/')) {
    const resetToken = hash.split('/')[1];
    handleResetRoute(resetToken);
    return;
  }
  if (hash.startsWith('watch/')) {
    const vid = hash.split('/')[1].split('?')[0];
    showWatch(vid);
  } else if (hash === 'profile') {
    showSection('profile');
    renderProfilePage();
  } else if (hash === 'music') {
    switchTab('music');
  } else if (hash.startsWith('chats/')) {
    // Deep link into a specific conversation — also what a browser back/forward
    // step lands on after openChat() pushed it, so re-entrant calls must no-op.
    const chatId = hash.split('/')[1];
    switchTab('chats');
    if (chatId && chatId !== currentChatId) openChat(chatId, true);
  } else if (hash === 'chats') {
    switchTab('chats');
    // Landed on the bare "chats" hash while a conversation was open — this is
    // what happens when the user (or a back gesture) steps back from
    // "chats/<id>", so collapse to the chat list, messenger-style.
    if (currentChatId) closeChatView();
  } else if (hash === 'admin') {
    switchTab('admin');
  } else {
    if (currentChatId) closeChatView();
    // If mini player is not active, show normal view
    const sec = currentTab === 'music' ? 'music' : (currentTab === 'chats' ? 'chats' : 'video');
    showSection(sec);
  }
}

function navigate(page, id) {
  if (page === 'home') {
    // If watching video, activate mini player instead of navigating away
    if (currentVideoId && $('section-watch') && $('section-watch').classList.contains('active')) {
      activateMiniPlayer();
    }
    location.hash = '';
    showSection(currentTab === 'music' ? 'music' : currentTab === 'chats' ? 'chats' : 'video');
  } else if (page === 'watch') {
    closeMiniPlayer();
    location.hash = `watch/${id}`;
  } else if (page === 'profile') {
    if (currentVideoId && $('section-watch') && $('section-watch').classList.contains('active')) {
      activateMiniPlayer();
    }
    location.hash = 'profile';
  }
}

function showSection(name) {
  // Navigating away from an in-progress video (switching tabs, opening a
  // profile, …) → keep it playing in the mini window instead of leaving it
  // running invisibly in a hidden section.
  if (name !== 'watch' && currentVideoId && !miniPlayerActive) {
    const wasWatching = $('section-watch')?.classList.contains('active');
    if (wasWatching) activateMiniPlayer();
  }
  document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
  const el = $(`section-${name}`);
  if (el) el.classList.add('active');
  // Tabs stay visible everywhere (incl. the watch page) — on mobile they're
  // the bottom nav bar and hiding them left no way to switch sections.
  $('nav-tabs').style.display = 'flex';
}

function switchTab(tab) {
  currentTab = tab;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
  if (tab === 'chats') {
    showSection('chats');
    // Only build the chat UI once. Re-entering #chats later — including the
    // hashchange that openChat() itself triggers when it pushes "chats/<id>",
    // and every back/forward step afterward — must NOT rebuild it, or that
    // rebuild races with (and destroys) whatever conversation is mid-load.
    if (!document.querySelector('.chat-layout')) renderChatSection();
    // Don't clobber a "chats/<id>" hash we may have arrived at (e.g. via a back/
    // forward step) with a fresh "chats" push — that would corrupt the history
    // stack. Only push when we're not already somewhere under #chats.
    if (!location.hash.slice(1).startsWith('chats')) location.hash = 'chats';
    requestNotifPermission();
  } else if (tab === 'admin') {
    showSection('admin');
    location.hash = 'admin';
    loadAdminPanel();
  } else {
    showSection(tab === 'music' ? 'music' : 'video');
    location.hash = tab === 'music' ? 'music' : '';
  }
}

// ═══ API helper ═══
async function api(method, path, body, isForm) {
  const opts = { method, headers: {} };
  if (token) opts.headers['Authorization'] = `Bearer ${token}`;
  if (body) {
    if (isForm) {
      opts.body = body;
    } else {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
  }
  const r = await fetch(path, opts);
  if (!r.ok) {
    const err = await r.json().catch(() => ({ detail: r.statusText }));
    throw new Error(err.detail || 'Ошибка');
  }
  return r.json();
}

// ═══ Session resilience ═══
function setupSessionResilience() {
  // Re-validate token periodically and on reconnect
  let lastOnline = Date.now();

  window.addEventListener('online', async () => {
    const downtime = Date.now() - lastOnline;
    if (token && downtime > 5000) {
      try {
        await loadUser();
      } catch {
        // Token still valid from server perspective; no action needed
      }
    }
  });

  window.addEventListener('offline', () => {
    lastOnline = Date.now();
  });

  // Heartbeat: silently re-check auth every 5 minutes
  setInterval(async () => {
    if (!token) return;
    try {
      const res = await fetch('/auth/me', {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (res.status === 401) {
        // Try refresh or just keep current session
        // Token expired — just keep working, re-auth on next action
      }
    } catch {
      // Network error — ignore, will retry
    }
  }, 300000);

  // Persist token redundantly
  window.addEventListener('storage', (e) => {
    if (e.key === 'mp_token' && e.newValue && e.newValue !== token) {
      token = e.newValue;
      loadUser();
    }
  });
}

// ═══ Toast ═══
function toast(msg, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// ═══ Format helpers ═══
function formatFileSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1024*1024) return (bytes/1024).toFixed(1) + ' КБ';
  return (bytes/(1024*1024)).toFixed(1) + ' МБ';
}

function fmtDur(s) {
  if (!s || isNaN(s)) return '0:00';
  s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h) return `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

function fmtViews(n) {
  if (!n) return '0';
  if (n >= 1000000) return (n / 1000000).toFixed(1).replace('.0', '') + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1).replace('.0', '') + 'K';
  return n.toString();
}

function fmtSize(b) {
  if (!b) return '';
  if (b > 1073741824) return (b / 1073741824).toFixed(1) + ' ГБ';
  if (b > 1048576) return (b / 1048576).toFixed(1) + ' МБ';
  return (b / 1024).toFixed(0) + ' КБ';
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const diff = (now - d) / 1000;
  if (diff < 60) return 'только что';
  if (diff < 3600) return Math.floor(diff / 60) + ' мин. назад';
  if (diff < 86400) return Math.floor(diff / 3600) + ' ч. назад';
  if (diff < 604800) return Math.floor(diff / 86400) + ' дн. назад';
  return d.toLocaleDateString('ru');
}

function esc(s) { const d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }

function detectMediaType(file) {
  const ext = (file.name || '').split('.').pop().toLowerCase();
  const videoExts = ['mp4','webm','mkv','mov','avi','flv','wmv','m4v','3gp'];
  const audioExts = ['mp3','ogg','wav','flac','aac','m4a','wma','opus'];
  if (videoExts.includes(ext)) return 'video';
  if (audioExts.includes(ext)) return 'music';
  if (file.type && file.type.startsWith('video/')) return 'video';
  if (file.type && file.type.startsWith('audio/')) return 'music';
  return 'video';
}

// ═══ SVG icons ═══
const ICONS = {
  like: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3H14zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"/></svg>`,
  dislike: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 15v4a3 3 0 0 0 3 3l4-9V2H5.72a2 2 0 0 0-2 1.7l-1.38 9a2 2 0 0 0 2 2.3H10zM17 2h2.67A2.31 2.31 0 0 1 22 4v7a2.31 2.31 0 0 1-2.33 2H17"/></svg>`,
  heart: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>`,
  heartFilled: `<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>`,
  plusAdd: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>`,
  plusAdded: `<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.3l2.4 2.4 4.6-4.9" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  user: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
  logout: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>`,
  upload: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
  camera: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>`,
  music: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`,
  video: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10,8 16,12 10,16" fill="currentColor"/></svg>`,
  delete: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>`,
  x: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  film: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/><line x1="17" y1="17" x2="22" y2="17"/></svg>`,
  folder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
  playCircle: `<svg viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="22" fill="rgba(0,0,0,0.45)"/><polygon points="19,14 36,24 19,34" fill="#fff"/></svg>`,
  pauseCircle: `<svg viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="22" fill="rgba(0,0,0,0.45)"/><rect x="16" y="14" width="5" height="20" rx="1" fill="#fff"/><rect x="27" y="14" width="5" height="20" rx="1" fill="#fff"/></svg>`,
  rewind: `<svg viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="22" fill="rgba(0,0,0,0.45)"/><text x="24" y="20" text-anchor="middle" fill="#fff" font-size="9" font-weight="bold">10</text><path d="M16 28a10 10 0 1 1 2.5 4" stroke="#fff" stroke-width="2.5" fill="none" stroke-linecap="round"/><polygon points="14,26 18.5,32 13,33" fill="#fff"/></svg>`,
  forward: `<svg viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="22" fill="rgba(0,0,0,0.45)"/><text x="24" y="20" text-anchor="middle" fill="#fff" font-size="9" font-weight="bold">10</text><path d="M32 28a10 10 0 1 0-2.5 4" stroke="#fff" stroke-width="2.5" fill="none" stroke-linecap="round"/><polygon points="34,26 29.5,32 35,33" fill="#fff"/></svg>`,
  playingAnim: `<svg viewBox="0 0 16 16" width="14" height="14" class="playing-anim-icon"><rect class="bar bar1" x="1" y="6" width="3" height="10" rx="1" fill="currentColor"/><rect class="bar bar2" x="6" y="2" width="3" height="14" rx="1" fill="currentColor"/><rect class="bar bar3" x="11" y="4" width="3" height="12" rx="1" fill="currentColor"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`,
  link: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  lock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  copy: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  share: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>`,
  play: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><polygon points="6,4 20,12 6,20"/></svg>`,
  pause: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><rect x="5" y="4" width="4" height="16" rx="1"/><rect x="15" y="4" width="4" height="16" rx="1"/></svg>`,
  info: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`,
};

// ═══ Auth ═══
function renderAuthArea() {
  const area = $('auth-area');
  if (currentUser) {
    const initial = (currentUser.display_name || currentUser.username || '?')[0].toUpperCase();
    const isOwner = currentUser.role === 'owner';
    area.innerHTML = `
      <div class="user-menu" onclick="toggleUserMenu(event)">
        <div class="user-avatar">${currentUser.avatar ? `<img src="${currentUser.avatar}">` : initial}</div>
        <div class="user-dropdown" id="user-dropdown">
          <div class="user-dropdown-item" onclick="navigate('profile')">
            ${ICONS.user} Мой профиль
          </div>
          ${isOwner ? `
          <div class="user-dropdown-divider"></div>
          <div class="user-dropdown-item" onclick="switchTab('admin');closeUserMenu()">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
            Панель администратора
          </div>` : ''}
          <div class="user-dropdown-divider"></div>
          <div class="user-dropdown-item" onclick="logout()">
            ${ICONS.logout} Выйти
          </div>
        </div>
      </div>
    `;
    // Show or hide admin tab in nav
    const adminTab = $('admin-nav-tab');
    if (adminTab) adminTab.style.display = isOwner ? '' : 'none';
  } else {
    area.innerHTML = `
      <button class="btn-outline" onclick="showAuthModal('login')">Войти</button>
      <button class="btn-accent" onclick="showAuthModal('register')">Регистрация</button>
    `;
    const adminTab = $('admin-nav-tab');
    if (adminTab) adminTab.style.display = 'none';
  }
}

function toggleUserMenu(e) {
  e && e.stopPropagation();
  const dd = $('user-dropdown');
  if (dd) dd.classList.toggle('show');
}
function closeUserMenu() {
  const dd = $('user-dropdown');
  if (dd) dd.classList.remove('show');
}

async function loadUser() {
  try {
    currentUser = await api('GET', '/auth/me');
  } catch {
    token = null;
    currentUser = null;
    localStorage.removeItem('mp_token');
  }
  renderAuthArea();
}

function logout() {
  token = null;
  currentUser = null;
  localStorage.removeItem('mp_token');
  renderAuthArea();
  if (location.hash === '#profile') location.hash = '';
  toast('Вы вышли', 'info');
}

function showAuthModal(mode) {
  const m = $('auth-modal');
  m.classList.add('show');
  $('auth-modal-title').textContent = mode === 'login' ? 'Войти' : 'Регистрация';
  const body = $('auth-modal-body');
  if (mode === 'login') {
    body.innerHTML = `
      <div class="auth-form">
        <input type="text" id="auth-login" class="input" placeholder="Email или username">
        <input type="password" id="auth-pass" class="input" placeholder="Пароль">
        <button class="btn-primary" onclick="doLogin()">Войти</button>
        <div class="auth-switch">Нет аккаунта? <a onclick="showAuthModal('register')">Зарегистрируйтесь</a></div>
        <div class="auth-switch" style="margin-top:4px"><a onclick="showForgotPassword()" style="color:var(--text3);font-size:12px">Забыли пароль?</a></div>
      </div>`;
  } else {
    body.innerHTML = `
      <div class="auth-form" id="reg-step-1">
        <input type="text" id="auth-name" class="input" placeholder="Имя">
        <input type="text" id="auth-username" class="input" placeholder="Username">
        <input type="email" id="auth-email" class="input" placeholder="Email">
        <input type="password" id="auth-pass" class="input" placeholder="Пароль (мин. 6 символов)">
        <button class="btn-primary" id="reg-send-code-btn" onclick="doSendVerification()">Получить код на email</button>
        <div class="auth-switch">Уже есть аккаунт? <a onclick="showAuthModal('login')">Войти</a></div>
      </div>`;
  }
}

function closeAuthModal() { $('auth-modal').classList.remove('show'); }

function showForgotPassword() {
  const m = $('auth-modal');
  m.classList.add('show');
  $('auth-modal-title').textContent = 'Восстановление пароля';
  $('auth-modal-body').innerHTML = `
    <div class="auth-form">
      <p style="font-size:13px;color:var(--text2);margin-bottom:12px">Введите email — мы отправим ссылку для сброса пароля.</p>
      <input type="email" id="forgot-email" class="input" placeholder="Email">
      <button class="btn-primary" onclick="doForgotPassword()">Отправить письмо</button>
      <div class="auth-switch"><a onclick="showAuthModal('login')">← Вернуться</a></div>
    </div>`;
}

// Password change now lives inside showEditProfileModal() (the "Настроить
// профиль" modal) — same `cp-current`/`cp-new`/`cp-new2` field IDs, so this
// still works unchanged from there.
async function doChangePassword() {
  const cur = $('cp-current')?.value;
  const np1 = $('cp-new')?.value;
  const np2 = $('cp-new2')?.value;
  if (!cur) return toast('Введите текущий пароль', 'error');
  if (!np1 || np1.length < 6) return toast('Пароль минимум 6 символов', 'error');
  if (np1 !== np2) return toast('Пароли не совпадают', 'error');
  try {
    await api('POST', '/auth/change-password', { current_password: cur, new_password: np1 });
    // Clear the fields rather than closing the modal — it's the shared
    // "Настроить профиль" modal, and the user may still be editing name/username.
    if ($('cp-current')) $('cp-current').value = '';
    if ($('cp-new')) $('cp-new').value = '';
    if ($('cp-new2')) $('cp-new2').value = '';
    toast('Пароль изменён', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function doForgotPassword() {
  const email = $('forgot-email')?.value.trim();
  if (!email) return toast('Введите email', 'error');
  try {
    const res = await api('POST', '/auth/forgot-password', { email });
    toast(res.message || 'Письмо отправлено', 'success');
    closeAuthModal();
  } catch (e) { toast(e.message, 'error'); }
}

// Password reset via link: #reset/<token>
async function handleResetRoute(token) {
  const m = $('auth-modal');
  m.classList.add('show');
  $('auth-modal-title').textContent = 'Новый пароль';
  $('auth-modal-body').innerHTML = `
    <div class="auth-form">
      <input type="password" id="reset-pwd" class="input" placeholder="Новый пароль (мин. 6 символов)">
      <input type="password" id="reset-pwd2" class="input" placeholder="Повторите пароль">
      <button class="btn-primary" onclick="doResetPassword('${token}')">Сохранить пароль</button>
    </div>`;
}

async function doResetPassword(token) {
  const p1 = $('reset-pwd')?.value;
  const p2 = $('reset-pwd2')?.value;
  if (!p1 || p1.length < 6) return toast('Пароль минимум 6 символов', 'error');
  if (p1 !== p2) return toast('Пароли не совпадают', 'error');
  try {
    const res = await api('POST', '/auth/reset-password', { token, new_password: p1 });
    toast(res.message || 'Пароль изменён', 'success');
    closeAuthModal();
    location.hash = '';
  } catch (e) { toast(e.message, 'error'); }
}

async function doLogin() {
  try {
    const res = await api('POST', '/auth/login', {
      login: $('auth-login').value.trim(),
      password: $('auth-pass').value,
    });
    token = res.token;
    localStorage.setItem('mp_token', token);
    location.reload();
  } catch (e) { toast(e.message, 'error'); }
}

async function doSendVerification() {
  const name = $('auth-name')?.value.trim();
  const username = $('auth-username')?.value.trim();
  const email = $('auth-email')?.value.trim();
  const pass = $('auth-pass')?.value;
  if (!name) return toast('Введите имя', 'error');
  if (!username || username.length < 3) return toast('Username минимум 3 символа', 'error');
  if (!email || !email.includes('@')) return toast('Введите корректный email', 'error');
  if (!pass || pass.length < 6) return toast('Пароль минимум 6 символов', 'error');

  const btn = $('reg-send-code-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Отправка…'; }
  try {
    const res = await api('POST', '/auth/send-verification', { email, username: name });
    if (!res.smtp_configured) {
      // SMTP not set up — register directly without a code
      await doRegister('');
    } else {
      // Show code input step
      const step1 = $('reg-step-1');
      if (step1) {
        step1.innerHTML = `
          <p style="font-size:13px;color:var(--text2);margin-bottom:8px">Код отправлен на <strong>${email}</strong>. Введите его ниже:</p>
          <input type="text" id="auth-vcode" class="input" placeholder="Код из письма" maxlength="5" inputmode="numeric" autocomplete="one-time-code">
          <button class="btn-primary" onclick="doRegister()">Создать аккаунт</button>
          <div class="auth-switch"><a onclick="showAuthModal('register')">← Назад</a></div>
          <div class="auth-switch" style="margin-top:4px"><a onclick="doSendVerificationRetry('${email}','${name}')" style="color:var(--text3);font-size:12px">Отправить ещё раз</a></div>`;
        // Save form data for final submit
        step1.dataset.name = name;
        step1.dataset.username = username;
        step1.dataset.email = email;
        step1.dataset.pass = pass;
      }
    }
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = 'Получить код на email'; }
    toast(e.message, 'error');
  }
}

async function doSendVerificationRetry(email, name) {
  try {
    await api('POST', '/auth/send-verification', { email, username: name });
    toast('Код отправлен повторно', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function doRegister(explicitCode) {
  const step1 = $('reg-step-1');
  let name, username, email, pass, code;
  if (step1 && step1.dataset.email) {
    // Coming from step 2 (code entered)
    name = step1.dataset.name;
    username = step1.dataset.username;
    email = step1.dataset.email;
    pass = step1.dataset.pass;
    code = explicitCode !== undefined ? explicitCode : ($('auth-vcode')?.value.trim() || '');
  } else {
    // Fallback (direct call without verification step — should not happen normally)
    name = $('auth-name')?.value.trim();
    username = $('auth-username')?.value.trim();
    email = $('auth-email')?.value.trim();
    pass = $('auth-pass')?.value;
    code = '';
  }
  try {
    const res = await api('POST', '/auth/register', {
      display_name: name,
      username,
      email,
      password: pass,
      verification_code: code,
    });
    token = res.token;
    localStorage.setItem('mp_token', token);
    location.reload();
  } catch (e) { toast(e.message, 'error'); }
}

// ═══ Search ═══
function doSearch() {
  const q = $('search-input').value.trim();
  if (!q) return;
  if (currentTab === 'music') loadMusic(q);
  else loadVideos(q);
}

// ═══ Videos ═══
async function loadVideos(search) {
  const grid = $('video-grid');
  const loader = $('video-loader');
  loader.style.display = 'flex';
  grid.innerHTML = '';
  try {
    const params = new URLSearchParams({ limit: '24' });
    if (search) params.set('search', search);
    const res = await api('GET', `/videos?${params}&status=all`);
    if (!res.videos.length) {
      grid.innerHTML = `<div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="48" height="48"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10,8 16,12 10,16"/></svg>
        <p>${search ? 'Ничего не найдено' : 'Пока нет видео'}</p>
      </div>`;
    } else {
      grid.innerHTML = res.videos.map(v => {
        const isReady = v.status === 'ready';
        const isProcessing = !isReady;
        const savedPos = isReady ? getWatchPos(v.id) : null;
        const watchedPct = savedPos ? Math.round(savedPos.t / savedPos.d * 100) : 0;
        return `
        <div class="video-card${isProcessing ? ' video-card-processing' : ''}" ${isReady ? `onclick="navigate('watch','${v.id}')"` : ''}>
          <div class="video-card-thumb">
            ${v.thumbnail ? `<img src="${v.thumbnail}" alt="" loading="lazy">` : `<div class="video-card-thumb-placeholder">${isProcessing ? '<div class="loader-small"></div>' : ''}</div>`}
            ${isReady ? `<div class="video-card-duration">${fmtDur(v.duration)}</div>` : `<div class="video-card-status-badge">${v.transcode_current ? `Обработка: ${v.transcode_current}` : 'Обработка...'}</div>`}
            ${watchedPct > 1 ? `<div class="video-card-watchbar"><div style="width:${watchedPct}%"></div></div>` : ''}
          </div>
          <div class="video-card-info">
            <div class="video-card-title">${esc(v.title)}</div>
            <div class="video-card-meta">
              <span>${esc(v.uploader_name || '')}</span>
              ${isReady ? `<span>${fmtViews(v.views || 0)} просм.</span>` : ''}
              <span>${fmtDate(v.created_at)}</span>
            </div>
          </div>
        </div>`;
      }).join('');
    }
  } catch (e) { grid.innerHTML = `<div class="empty-state"><p>Ошибка: ${esc(e.message)}</p></div>`; }
  loader.style.display = 'none';
}

// ═══ Watch-position memory (resume where you left off) ═══
const WATCH_POS_KEY = 'mp_watch_pos_v1';

function _watchPosAll() {
  try { return JSON.parse(localStorage.getItem(WATCH_POS_KEY)) || {}; } catch { return {}; }
}
function getWatchPos(videoId) {
  const e = _watchPosAll()[videoId];
  return e && e.d > 0 ? e : null;
}
function saveWatchPos(videoId, t, d) {
  if (!videoId || !d) return;
  const all = _watchPosAll();
  if (t / d > 0.95 || t < 5) { delete all[videoId]; }
  else { all[videoId] = { t: Math.floor(t), d: Math.floor(d) }; }
  try { localStorage.setItem(WATCH_POS_KEY, JSON.stringify(all)); } catch {}
}
function clearWatchPos(videoId) {
  const all = _watchPosAll();
  delete all[videoId];
  try { localStorage.setItem(WATCH_POS_KEY, JSON.stringify(all)); } catch {}
}

// Floating "Продолжить с 4:12" pill over the player
function showResumeButton(videoId) {
  const saved = getWatchPos(videoId);
  document.getElementById('resume-pill')?.remove();
  if (!saved || saved.t < 15) return;
  const pill = document.createElement('button');
  pill.id = 'resume-pill';
  pill.className = 'resume-pill';
  pill.innerHTML = `${ICONS.play || ''}<span>Продолжить с ${fmtDur(saved.t)}</span>`;
  pill.onclick = (e) => {
    e.stopPropagation();
    const v = $('video-el');
    if (v) v.currentTime = saved.t;
    pill.remove();
  };
  $('player-container').appendChild(pill);
  setTimeout(() => pill.remove(), 10000);
}

// ═══ Watch page ═══
async function showWatch(videoId) {
  // Opening the SAME video that's already loaded (from the mini window, the
  // grid, a recommendation, the back button…) — keep playing from the same
  // spot instead of re-initializing and starting over.
  const vEl = $('video-el');
  const sameVideoInProgress = videoId === currentVideoId
    && vEl && vEl.currentTime > 0 && !vEl.ended;
  const resumeFromMini = (_expandingFromMini || miniPlayerActive || sameVideoInProgress)
    && videoId === currentVideoId;
  _expandingFromMini = false;

  // If the mini window is open — reclaim the <video> element into the big
  // player (it physically lives inside whichever container shows it). This
  // matters for a DIFFERENT video too: otherwise the new video would start
  // playing inside the mini window.
  if (miniPlayerActive) {
    const pc = $('player-container');
    if (vEl && pc) pc.insertBefore(vEl, pc.firstChild);
    miniPlayerActive = false;
    $('mini-player').style.display = 'none';
  }

  showSection('watch');
  const info = $('watch-info');
  info.innerHTML = '<div class="loader-wrap"><div class="loader"></div></div>';

  let shareToken = '';
  const hashParts = location.hash.split('?');
  if (hashParts.length > 1) {
    const params = new URLSearchParams(hashParts[1]);
    shareToken = params.get('share') || '';
  }
  const shareQuery = shareToken ? `?share=${encodeURIComponent(shareToken)}` : '';

  try {
    const v = await api('GET', `/videos/${videoId}${shareQuery}`);
    currentVideoData = v;
    currentVideoId = videoId;

    const likeCount = (v.liked_by || []).length;
    const dislikeCount = (v.disliked_by || []).length;
    const myVote = currentUser ? ((v.liked_by || []).includes(currentUser.id) ? 'like' : (v.disliked_by || []).includes(currentUser.id) ? 'dislike' : null) : null;

    const isOwnVideo = currentUser && v.uploader_id === currentUser.id;
    const uploaderClick = isOwnVideo ? `navigate('profile')` : `showUserProfile('${v.uploader_id}')`;

    info.innerHTML = `
      <div class="watch-title">${esc(v.title)}</div>
      <div class="watch-meta">
        <span>${fmtViews(v.views)} просмотров</span>
        <span>${fmtDate(v.created_at)}</span>
        ${v.source_width && v.source_height ? `<span>Оригинал: ${v.source_width}×${v.source_height}</span>` : ''}
      </div>
      <div class="watch-actions" id="watch-actions">
        <button class="vote-btn${myVote === 'like' ? ' active-like' : ''}" id="btn-like" onclick="voteVideo('${v.id}','like')">
          ${ICONS.like} <span id="like-count">${likeCount}</span>
        </button>
        <div class="vote-divider"></div>
        <button class="vote-btn${myVote === 'dislike' ? ' active-dislike' : ''}" id="btn-dislike" onclick="voteVideo('${v.id}','dislike')">
          ${ICONS.dislike} <span id="dislike-count">${dislikeCount}</span>
        </button>
      </div>
      <div class="watch-uploader" onclick="${uploaderClick}" style="cursor:pointer">
        <div class="watch-uploader-avatar">${v.uploader_avatar ? `<img src="${v.uploader_avatar}" alt="">` : esc((v.uploader_name || '?')[0].toUpperCase())}</div>
        <div>
          <div style="font-weight:500">${esc(v.uploader_name)}</div>
        </div>
        ${!isOwnVideo && currentUser ? `<button class="btn-outline" onclick="event.stopPropagation(); startPrivateChat('${v.uploader_id}')" style="margin-left:auto">Написать</button>` : ''}
      </div>
      ${v.description ? `
        <div class="watch-description-wrap" id="desc-wrap">
          <div class="watch-description-label">Описание</div>
          <div class="watch-description collapsed" id="watch-desc">${esc(v.description)}</div>
          <button class="desc-toggle-btn" id="desc-toggle" onclick="toggleDescription()">Показать полностью</button>
        </div>
      ` : ''}
    `;

    if (!resumeFromMini) {
      initHlsPlayer(videoId, v, shareToken);
      showResumeButton(videoId);
    }
    setupPlayerOverlays();
    updateMediaSession(v.title, v.uploader_name || '', '', v.thumbnail);
    loadRecommendations(videoId);
  } catch (e) {
    info.innerHTML = `<div class="empty-state"><p>${esc(e.message)}</p></div>`;
  }
}

async function loadRecommendations(videoId) {
  const info = $('watch-info');
  if (!info) return;

  let recsContainer = document.getElementById('recommendations-section');
  if (!recsContainer) {
    recsContainer = document.createElement('div');
    recsContainer.id = 'recommendations-section';
    recsContainer.className = 'recommendations';
    info.after(recsContainer);
  }
  recsContainer.innerHTML = '<div class="loader-wrap"><div class="loader"></div></div>';

  try {
    const res = await api('GET', `/videos/${videoId}/recommendations`);
    recommendationList = res.recommendations || [];
    if (!recommendationList.length) {
      recsContainer.innerHTML = '';
      return;
    }
    const reasonLabels = {
      series: 'Сериал',
      similar: 'Похожее',
      tags: 'По тегам',
      uploader: 'Этот автор',
    };
    recsContainer.innerHTML = `
      <h3 style="margin-bottom:12px;font-size:16px;font-weight:600;">Рекомендации</h3>
      ${recommendationList.map(r => `
        <div class="rec-item" onclick="navigate('watch','${r.id}')">
          <div class="rec-item-thumb">
            ${r.thumbnail ? `<img src="${r.thumbnail}" alt="">` : ''}
            ${r.duration ? `<span class="video-card-duration">${fmtDur(r.duration)}</span>` : ''}
          </div>
          <div class="rec-item-info">
            <div class="rec-item-title">${esc(r.title)}</div>
            <div class="rec-item-meta">${esc(r.uploader_name || '')} &middot; ${fmtViews(r.views || 0)} просм.</div>
            ${r.match_reason ? `<span class="rec-badge">${reasonLabels[r.match_reason] || r.match_reason}</span>` : ''}
          </div>
        </div>
      `).join('')}
    `;
  } catch {
    recsContainer.innerHTML = '';
  }
}

// ═══ Prev/Next video navigation ═══
function navigatePrevVideo() {
  if (!recommendationList.length) return;
  // Navigate to last recommendation (as "previous")
  const prevId = recommendationList[recommendationList.length - 1]?.id;
  if (prevId) navigate('watch', prevId);
}

function navigateNextVideo() {
  if (!recommendationList.length) return;
  const nextId = recommendationList[0]?.id;
  if (nextId) navigate('watch', nextId);
}

async function voteVideo(videoId, type) {
  if (!currentUser) { showAuthModal('login'); return; }
  try {
    const res = await api('POST', `/videos/${videoId}/${type}`);
    $('like-count').textContent = res.likes;
    $('dislike-count').textContent = res.dislikes;
    $('btn-like').className = `vote-btn${res.my_vote === 'like' ? ' active-like' : ''}`;
    $('btn-dislike').className = `vote-btn${res.my_vote === 'dislike' ? ' active-dislike' : ''}`;
  } catch (e) { toast(e.message, 'error'); }
}

function toggleDescription() {
  const desc = $('watch-desc');
  const btn = $('desc-toggle');
  if (!desc || !btn) return;
  desc.classList.toggle('collapsed');
  btn.textContent = desc.classList.contains('collapsed') ? 'Показать полностью' : 'Свернуть';
}

async function showUserProfile(userId) {
  showSection('profile');
  const page = $('profile-page');
  page.innerHTML = '<div class="loader-wrap"><div class="loader"></div></div>';
  try {
    const res = await api('GET', `/users/search?q=&user_id=${userId}`);
    const user = res.users ? res.users.find(u => u.id === userId) : null;
    if (!user) { page.innerHTML = '<div class="empty-state"><p>Пользователь не найден</p></div>'; return; }

    const vRes = await api('GET', `/videos?limit=50&uploader=${userId}`);
    const mRes = await api('GET', `/music?limit=50&uploader=${userId}`);
    const userVideos = (vRes.videos || []).filter(v => v.uploader_id === userId && v.status === 'ready');
    const userTracks = (mRes.tracks || []).filter(t => t.uploader_id === userId);

    page.innerHTML = `
      <div class="profile-header">
        <div class="profile-avatar">${user.avatar ? `<img src="${user.avatar}" alt="">` : esc((user.display_name || user.username || '?')[0].toUpperCase())}</div>
        <div class="profile-info">
          <div class="profile-display-name">${esc(user.display_name || user.username)}</div>
          <div class="profile-username">@${esc(user.username)}</div>
        </div>
        ${currentUser ? `<button class="btn-accent" onclick="startPrivateChat('${userId}')">Написать</button>` : ''}
      </div>
      <div class="profile-nav">
        <button class="profile-nav-btn active" onclick="showAuthorTab(this, 'author-videos')">Видео (${userVideos.length})</button>
        <button class="profile-nav-btn" onclick="showAuthorTab(this, 'author-music')">Музыка (${userTracks.length})</button>
      </div>
      <div id="author-videos" class="author-content-tab">
        ${userVideos.length ? userVideos.map(v => `
          <div class="my-video-item" onclick="navigate('watch','${v.id}')">
            <div class="my-video-thumb">${v.thumbnail ? `<img src="${v.thumbnail}" alt="">` : ''}</div>
            <div class="my-video-info">
              <div class="my-video-title">${esc(v.title)}</div>
              <div class="my-video-meta">${fmtViews(v.views || 0)} просм. &middot; ${fmtDate(v.created_at)}</div>
            </div>
          </div>
        `).join('') : '<div class="empty-state"><p>Нет видео</p></div>'}
      </div>
      <div id="author-music" class="author-content-tab" style="display:none">
        ${userTracks.length ? userTracks.map((t, i) => `
          <div class="music-track" onclick="playMyTrack('${t.id}')">
            <div class="music-track-num">${i + 1}</div>
            <div class="music-track-cover cover-play-wrap">
              ${t.cover ? `<img src="${t.cover}" alt="">` : ICONS.music}
              <div class="cover-play-overlay">${ICONS.play}</div>
            </div>
            <div class="music-track-info">
              <div class="music-track-title">${esc(t.title)}</div>
              <div class="music-track-artist">${esc(t.artist)}</div>
            </div>
            <div class="music-track-duration">${fmtDur(t.duration)}</div>
          </div>
        `).join('') : '<div class="empty-state"><p>Нет музыки</p></div>'}
      </div>
    `;
  } catch (e) { page.innerHTML = `<div class="empty-state"><p>${esc(e.message)}</p></div>`; }
}

function showAuthorTab(btn, tabId) {
  btn.closest('.profile-nav').querySelectorAll('.profile-nav-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  document.querySelectorAll('.author-content-tab').forEach(t => t.style.display = 'none');
  const tab = document.getElementById(tabId);
  if (tab) tab.style.display = '';
}

function initHlsPlayer(videoId, videoData, shareToken) {
  const video = $('video-el');
  let masterUrl = `/stream/${videoId}/master.m3u8${token ? '?token=' + encodeURIComponent(token) : ''}`;
  if (shareToken) {
    masterUrl += (masterUrl.includes('?') ? '&' : '?') + 'share=' + encodeURIComponent(shareToken);
  }

  if (hls) { hls.destroy(); hls = null; }
  video.pause();

  if (Hls.isSupported()) {
    hls = new Hls({ maxBufferLength: 30, maxMaxBufferLength: 60, startLevel: -1 });
    hls.loadSource(masterUrl);
    hls.attachMedia(video);

    hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
      buildQualityMenu(data.levels);
      video.play().catch(() => {
        // Autoplay blocked (mobile policy) — show overlay so user can tap to start
        $('play-overlay').classList.remove('hidden');
      });
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => updateQualityLabel(data.level));
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal) {
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
        else { hls.destroy(); toast('Ошибка воспроизведения', 'error'); }
      }
    });
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = masterUrl;
    video.addEventListener('loadedmetadata', () => {
      video.play().catch(() => {
        $('play-overlay').classList.remove('hidden');
      });
    });
  }

  $('progress-played').style.width = '0';
  $('progress-buffer').style.width = '0';
  $('progress-seek').value = 0;
  $('time-display').textContent = '0:00 / 0:00';
  $('icon-play').style.display = '';
  $('icon-pause').style.display = 'none';
  $('play-overlay').classList.remove('hidden');
  // New video starts paused until autoplay kicks in — reflect on center btn
  $('player-container')?.classList.add('is-paused');
  const cip = $('center-icon-play'), ciz = $('center-icon-pause');
  if (cip) cip.style.display = '';
  if (ciz) ciz.style.display = 'none';
  // Keep the chosen playback speed across videos (a new source resets it to 1)
  video.playbackRate = currentSpeed;
  const speedLabel = $('speed-label');
  if (speedLabel) speedLabel.textContent = currentSpeed === 1 ? '1x' : currentSpeed + 'x';
}

function buildQualityMenu(levels) {
  const menu = $('quality-menu');
  menu.innerHTML = '';

  const autoOpt = document.createElement('div');
  autoOpt.className = 'quality-option active';
  autoOpt.dataset.level = '-1';
  autoOpt.innerHTML = 'Авто';
  autoOpt.onclick = () => setQuality(-1);
  menu.appendChild(autoOpt);

  const sorted = levels.map((l, i) => ({ ...l, idx: i })).sort((a, b) => b.height - a.height);
  for (const level of sorted) {
    const opt = document.createElement('div');
    opt.className = 'quality-option';
    opt.dataset.level = level.idx;
    let badge = '';
    if (level.height >= 4320) badge = '<span class="badge">8K</span>';
    else if (level.height >= 2160) badge = '<span class="badge">4K</span>';
    else if (level.height >= 1440) badge = '<span class="badge">QHD</span>';
    opt.innerHTML = level.height + 'p' + badge;
    opt.onclick = () => setQuality(level.idx);
    menu.appendChild(opt);
  }
  if (hls) updateQualityLabel(hls.currentLevel);
}

function setQuality(levelIdx) {
  if (!hls) return;
  hls.currentLevel = levelIdx;
  document.querySelectorAll('#quality-menu .quality-option').forEach(o => {
    o.classList.toggle('active', parseInt(o.dataset.level) === levelIdx);
  });
  $('quality-label').textContent = levelIdx === -1 ? 'Авто' : (hls.levels[levelIdx]?.height + 'p' || 'Авто');
  $('quality-menu').classList.remove('show');
}

function updateQualityLabel(levelIdx) {
  if (!hls || levelIdx < 0) { $('quality-label').textContent = 'Авто'; return; }
  const level = hls.levels[levelIdx];
  if (level) $('quality-label').textContent = level.height + 'p';
}

function toggleQualityMenu() { $('quality-menu').classList.toggle('show'); $('speed-menu')?.classList.remove('show'); }

// ═══ Playback speed ═══
const SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
let currentSpeed = 1; // remembered for the session, re-applied on every new video

function buildSpeedMenu() {
  const menu = $('speed-menu');
  if (!menu) return;
  menu.innerHTML = '';
  for (const rate of SPEED_OPTIONS) {
    const opt = document.createElement('div');
    opt.className = 'quality-option' + (rate === currentSpeed ? ' active' : '');
    opt.textContent = rate === 1 ? 'Обычная' : rate + 'x';
    opt.onclick = () => setSpeed(rate);
    menu.appendChild(opt);
  }
}

function setSpeed(rate) {
  currentSpeed = rate;
  const v = $('video-el');
  if (v) v.playbackRate = rate;
  const label = $('speed-label');
  if (label) label.textContent = rate === 1 ? '1x' : rate + 'x';
  buildSpeedMenu();
  $('speed-menu')?.classList.remove('show');
}

function toggleSpeedMenu() {
  buildSpeedMenu();
  $('speed-menu').classList.toggle('show');
  $('quality-menu')?.classList.remove('show');
}

function stepSpeed(dir) {
  const idx = SPEED_OPTIONS.indexOf(currentSpeed);
  const next = SPEED_OPTIONS[Math.max(0, Math.min(SPEED_OPTIONS.length - 1, idx + dir))];
  setSpeed(next);
  toast(`Скорость: ${next === 1 ? 'обычная' : next + 'x'}`, 'info');
}

// ═══ Video controls ═══
function togglePlay() {
  const v = $('video-el');
  if (v.paused) { v.play(); $('icon-play').style.display = 'none'; $('icon-pause').style.display = ''; $('play-overlay').classList.add('hidden'); }
  else { v.pause(); $('icon-play').style.display = ''; $('icon-pause').style.display = 'none'; }
}

function skipTime(delta) {
  const v = $('video-el');
  v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + delta));
}

function toggleMute() {
  const v = $('video-el');
  v.muted = !v.muted;
  $('icon-vol').style.display = v.muted ? 'none' : '';
  $('icon-mute').style.display = v.muted ? '' : 'none';
  $('volume-slider').value = v.muted ? 0 : v.volume * 100;
  updateVideoVolumeBadge();
}

function toggleFullscreen() {
  const c = $('player-container');
  document.fullscreenElement ? document.exitFullscreen() : c.requestFullscreen();
}

// ═══ PiP / Mini player ═══
function togglePiP() {
  const video = $('video-el');
  if (document.pictureInPictureElement) {
    document.exitPictureInPicture();
  } else if (video && video.readyState >= 1) {
    video.requestPictureInPicture().catch(() => {
      // Fallback to custom mini player
      activateMiniPlayer();
    });
  }
}

function activateMiniPlayer() {
  if (!currentVideoId || miniPlayerActive) return;
  const video = $('video-el');
  if (!video || video.paused && !video.currentTime) return;

  miniPlayerActive = true;
  const mp = $('mini-player');
  mp.style.display = 'block';
  $('mini-player-title').textContent = currentVideoData?.title || '';

  // Sync mini player state right away (don't wait for the next timeupdate)
  $('mini-icon-play').style.display = video.paused ? '' : 'none';
  $('mini-icon-pause').style.display = video.paused ? 'none' : '';
  if (video.duration) {
    const pct = (video.currentTime / video.duration) * 100;
    $('mini-progress-played').style.width = pct + '%';
    $('mini-progress-seek').value = (video.currentTime / video.duration) * 1000;
    $('mini-time').textContent = `${fmtDur(video.currentTime)} / ${fmtDur(video.duration)}`;
  }
  // Briefly pin the controls visible so the window is obviously interactive
  mp.classList.add('controls-pinned');
  setTimeout(() => mp.classList.remove('controls-pinned'), 1800);

  // Move video element to mini player
  const miniWrap = mp.querySelector('.mini-player-video-wrap');
  miniWrap.insertBefore(video, miniWrap.firstChild);
}

function closeMiniPlayer() {
  if (!miniPlayerActive) return;
  miniPlayerActive = false;
  const mp = $('mini-player');
  mp.style.display = 'none';

  // Move video back to main player
  const video = $('video-el');
  const playerContainer = $('player-container');
  if (video && playerContainer) {
    playerContainer.insertBefore(video, playerContainer.firstChild);
  }

  // Stop playback
  const v = $('video-el');
  if (v) { v.pause(); }
  currentVideoId = null;
  currentVideoData = null;
}

let _expandingFromMini = false;

function expandMiniPlayer() {
  if (!miniPlayerActive || !currentVideoId) return;

  // Move video back to main player
  const video = $('video-el');
  const playerContainer = $('player-container');
  if (video && playerContainer) {
    playerContainer.insertBefore(video, playerContainer.firstChild);
  }

  miniPlayerActive = false;
  $('mini-player').style.display = 'none';
  // Tell showWatch this is the SAME video coming back from the mini window —
  // playback must continue from where it is, not re-init and start over.
  _expandingFromMini = true;
  location.hash = `watch/${currentVideoId}`;
  // In case the hash was already "watch/<id>" (no hashchange fires) — show
  // the section explicitly.
  if (location.hash === `#watch/${currentVideoId}`) showWatch(currentVideoId);
}

// ─── Mini player: drag to move + size toggle ───
const MINI_SIZES = [280, 360, 460];
let _miniSizeIdx = 1;

function toggleMiniPlayerSize() {
  _miniSizeIdx = (_miniSizeIdx + 1) % MINI_SIZES.length;
  $('mini-player').style.width = MINI_SIZES[_miniSizeIdx] + 'px';
}

function initMiniPlayerDrag() {
  const mp = $('mini-player');
  if (!mp) return;
  let startX = 0, startY = 0, startLeft = 0, startTop = 0, dragging = false, moved = false;

  mp.addEventListener('pointerdown', (e) => {
    // Buttons and the seek bar handle their own input — don't hijack them
    if (e.target.closest('.mini-ctrl-btn') || e.target.closest('.mini-progress-wrap')) return;
    const r = mp.getBoundingClientRect();
    startX = e.clientX; startY = e.clientY;
    startLeft = r.left; startTop = r.top;
    dragging = true; moved = false;
    mp.setPointerCapture(e.pointerId);
  });
  mp.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX, dy = e.clientY - startY;
    if (!moved && Math.hypot(dx, dy) < 6) return; // click, not a drag (yet)
    moved = true;
    mp.classList.add('dragging');
    const w = mp.offsetWidth, h = mp.offsetHeight;
    const left = Math.max(4, Math.min(window.innerWidth - w - 4, startLeft + dx));
    const top = Math.max(4, Math.min(window.innerHeight - h - 4, startTop + dy));
    mp.style.left = left + 'px';
    mp.style.top = top + 'px';
    mp.style.right = 'auto';
    mp.style.bottom = 'auto';
  });
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    mp.classList.remove('dragging');
    if (moved) {
      // Swallow the click this drag would otherwise fire (it would expand)
      const stop = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
      mp.addEventListener('click', stop, { capture: true, once: true });
      setTimeout(() => mp.removeEventListener('click', stop, { capture: true }), 100);
    }
  };
  mp.addEventListener('pointerup', endDrag);
  mp.addEventListener('pointercancel', endDrag);
}

function miniPlayerTogglePlay() {
  const v = $('video-el');
  if (!v) return;
  if (v.paused) {
    v.play();
    $('mini-icon-play').style.display = 'none';
    $('mini-icon-pause').style.display = '';
  } else {
    v.pause();
    $('mini-icon-play').style.display = '';
    $('mini-icon-pause').style.display = 'none';
  }
}

// ═══ Volume percentage badges ═══
function updateVideoVolumeBadge() {
  const v = $('video-el');
  let badge = $('vol-pct-video');
  if (!badge) {
    badge = document.createElement('span');
    badge.id = 'vol-pct-video';
    badge.className = 'vol-pct-badge';
    const slider = $('volume-slider');
    if (slider && slider.parentElement) {
      slider.parentElement.style.position = 'relative';
      slider.parentElement.appendChild(badge);
    }
  }
  const pct = v.muted ? 0 : Math.round(v.volume * 100);
  badge.textContent = pct + '%';
}

function updateMusicVolumeBadge() {
  let badge = $('vol-pct-music');
  if (!badge) {
    badge = document.createElement('span');
    badge.id = 'vol-pct-music';
    badge.className = 'vol-pct-badge';
    const slider = $('music-volume');
    if (slider && slider.parentElement) {
      slider.parentElement.style.position = 'relative';
      slider.parentElement.appendChild(badge);
    }
  }
  const pct = musicAudio.muted ? 0 : Math.round(musicAudio.volume * 100);
  badge.textContent = pct + '%';
}

// ═══ YouTube-style player overlays (fixed for PC) ═══
function setupPlayerOverlays() {
  const container = $('player-container');
  if (!container) return;

  let overlay = container.querySelector('.player-tap-overlay');
  if (overlay) overlay.remove();

  overlay = document.createElement('div');
  overlay.className = 'player-tap-overlay';
  overlay.innerHTML = `
    <div class="tap-zone tap-zone-left" data-action="rewind"></div>
    <div class="tap-zone tap-zone-center" data-action="playpause"></div>
    <div class="tap-zone tap-zone-right" data-action="forward"></div>
  `;
  // Insert overlay BEFORE the controls so controls stay on top
  const controls = container.querySelector('.player-controls');
  if (controls) {
    container.insertBefore(overlay, controls);
  } else {
    container.appendChild(overlay);
  }

  // Double-tap for rewind/forward, single tap for play/pause (touch only)
  let lastTapTime = 0;
  let lastTapZone = null;
  let singleTapTimer = null;

  overlay.addEventListener('click', (e) => {
    const zone = e.target.closest('.tap-zone');
    if (!zone) return;
    e.preventDefault();
    e.stopPropagation();

    const now = Date.now();
    const action = zone.dataset.action;

    if (action === 'playpause') {
      const v = $('video-el');
      if (v.paused) {
        // Paused → play (and surface the controls so the bar is discoverable)
        togglePlay();
        showTapFeedback(container, 'play');
        resetControlsTimeout();
      } else {
        // Playing → toggle controls visibility, don't pause
        if (playerControlsVisible) {
          clearTimeout(playerControlsTimeout);
          hidePlayerControls();
        } else {
          resetControlsTimeout();
        }
      }
      return; // don't fall through to the unconditional reset below
    } else {
      // Left/right zones: double-tap to skip; single tap shows controls
      const isTouch = 'ontouchstart' in window;
      if (isTouch) {
        if (now - lastTapTime < 400 && lastTapZone === action) {
          clearTimeout(singleTapTimer);
          if (action === 'rewind') { skipTime(-10); showTapFeedback(container, 'rewind'); }
          else if (action === 'forward') { skipTime(10); showTapFeedback(container, 'forward'); }
          lastTapTime = 0;
        } else {
          lastTapTime = now;
          lastTapZone = action;
          singleTapTimer = setTimeout(() => {
            // Single tap on side zone — just show controls
            resetControlsTimeout();
            lastTapTime = 0;
          }, 400);
        }
      } else {
        // PC: single click on side zones — show controls
        resetControlsTimeout();
      }
    }

    resetControlsTimeout();
  });

  // Show/hide controls on mouse move.
  // NOTE: after a tap, mobile browsers synthesize mouse events (incl.
  // mousemove) — without this guard the synthetic mousemove showed the
  // controls a moment before the real tap handler ran, which then read
  // "controls are visible" and hid them again: net result, a single tap
  // flashed the controls off instead of showing them.
  let _lastTouchTs = 0;
  container.addEventListener('touchstart', () => { _lastTouchTs = Date.now(); }, { passive: true, capture: true });
  container.addEventListener('mousemove', () => {
    if (Date.now() - _lastTouchTs < 800) return;
    showPlayerControls();
    resetControlsTimeout();
  });

  container.addEventListener('mouseleave', () => {
    // Same synthetic-mouse-event guard as mousemove above: a tap also fires
    // a fake mouseleave right after click, which instantly re-hid the
    // controls the tap had just shown.
    if (Date.now() - _lastTouchTs < 800) return;
    const video = $('video-el');
    if (video && !video.paused) {
      hidePlayerControls();
    }
  });

  container.addEventListener('touchstart', (e) => {
    if (e.target.closest('.player-controls')) return;
    if (e.target.closest('.tap-zone')) return;
    // Buttons that float over the video (center play/pause, resume pill)
    // handle their own clicks — if this handler also ran, it hid the
    // controls on touchstart, which removed the center button from under
    // the finger BEFORE its click could fire (= center pause "didn't work").
    if (e.target.closest('.player-center-toggle') || e.target.closest('.resume-pill')) return;
    if (playerControlsVisible) {
      hidePlayerControls();
    } else {
      showPlayerControls();
      resetControlsTimeout();
    }
  }, { passive: true });
}

function showPlayerControls() {
  const container = $('player-container');
  if (!container) return;
  container.classList.add('controls-visible');
  playerControlsVisible = true;
}

function hidePlayerControls() {
  const container = $('player-container');
  if (!container) return;
  const video = $('video-el');
  if (video && video.paused) return;
  container.classList.remove('controls-visible');
  playerControlsVisible = false;
}

function resetControlsTimeout() {
  clearTimeout(playerControlsTimeout);
  showPlayerControls();
  playerControlsTimeout = setTimeout(() => {
    hidePlayerControls();
  }, 3000);
}

function showTapFeedback(container, type) {
  const feedback = document.createElement('div');
  feedback.className = 'tap-feedback';

  let icon = '';
  let posClass = '';
  if (type === 'play') {
    icon = ICONS.playCircle;
    posClass = 'tap-feedback-center';
  } else if (type === 'pause') {
    icon = ICONS.pauseCircle;
    posClass = 'tap-feedback-center';
  } else if (type === 'rewind') {
    icon = ICONS.rewind + '<span class="tap-feedback-label">10 сек</span>';
    posClass = 'tap-feedback-left';
  } else if (type === 'forward') {
    icon = ICONS.forward + '<span class="tap-feedback-label">10 сек</span>';
    posClass = 'tap-feedback-right';
  }

  feedback.classList.add(posClass);
  feedback.innerHTML = icon;
  container.appendChild(feedback);

  requestAnimationFrame(() => {
    feedback.classList.add('tap-feedback-animate');
  });

  setTimeout(() => feedback.remove(), 600);
}

// ═══ Music ═══
let musicSubTab = 'all'; // 'all' | 'my'
let allTracksCache = [];

function switchMusicSubTab(tab) {
  musicSubTab = tab;
  document.querySelectorAll('.music-sub-tab').forEach(b => b.classList.toggle('active', b.dataset.mtab === tab));
  if (tab === 'my') {
    loadMyMusic();
  } else {
    loadMusic();
  }
}

async function loadMyMusic() {
  if (!currentUser) { showAuthModal('login'); return; }
  const list = $('music-list');
  const loader = $('music-loader');
  loader.style.display = 'flex';
  list.innerHTML = '';
  try {
    const res = await api('GET', '/music?limit=100');
    const allTracks = res.tracks || [];
    // My tracks = uploaded by me OR liked by me
    const myTracks = allTracks.filter(t =>
      t.uploader_id === currentUser.id || (t.liked_by && t.liked_by.includes(currentUser.id))
    );
    if (!myTracks.length) {
      list.innerHTML = `<div class="empty-state">${ICONS.music}<p>У вас пока нет треков.<br>Загрузите музыку или нажмите ➕ на понравившихся треках.</p></div>`;
    } else {
      musicQueue = myTracks;
      // Keep next/prev anchored to the playing track in the NEW queue
      musicIdx = musicQueue.findIndex(t => t.id === currentTrackId);
      list.innerHTML = myTracks.map((t, i) => renderMusicTrack(t, i)).join('');
    }
  } catch (e) { list.innerHTML = `<div class="empty-state"><p>${esc(e.message || 'Ошибка')}</p></div>`; }
  loader.style.display = 'none';
}

async function loadMusic(search) {
  const list = $('music-list');
  const loader = $('music-loader');
  loader.style.display = 'flex';
  list.innerHTML = '';
  try {
    const params = new URLSearchParams({ limit: '50' });
    if (search) params.set('search', search);
    const res = await api('GET', `/music?${params}`);
    musicQueue = res.tracks;
    musicIdx = musicQueue.findIndex(t => t.id === currentTrackId);
    if (!res.tracks.length) {
      list.innerHTML = `<div class="empty-state">${ICONS.music}<p>${search ? 'Ничего не найдено' : 'Пока нет музыки'}</p></div>`;
    } else {
      list.innerHTML = res.tracks.map((t, i) => renderMusicTrack(t, i)).join('');
    }
  } catch (e) { list.innerHTML = `<div class="empty-state"><p>Ошибка: ${esc(e.message)}</p></div>`; }
  loader.style.display = 'none';
}

function renderMusicTrack(t, i) {
  const likeCount = (t.liked_by || []).length;
  const isLiked = currentUser && (t.liked_by || []).includes(currentUser.id);
  const isOwn = currentUser && t.uploader_id === currentUser.id;
  const isPlaying = currentTrackId != null && t.id === currentTrackId;
  const isPaused = isPlaying && musicAudio.paused;
  // Own uploads can be deleted from the platform entirely; everything else
  // can only be added to / removed from your personal "Моя музыка" list —
  // that never deletes the track itself, just your own association with it.
  const actionBtn = isOwn
    ? `<button class="music-like-btn" onclick="deleteTrackEverywhere('${t.id}',event)" title="Удалить с платформы">
        ${ICONS.delete}
      </button>`
    : `<button class="music-like-btn${isLiked ? ' liked' : ''}" onclick="toggleMyMusicTrack('${t.id}',this,event)" title="${isLiked ? 'Убрать из моей музыки' : 'Добавить в мою музыку'}">
        ${isLiked ? ICONS.plusAdded : ICONS.plusAdd}
        ${likeCount > 0 ? `<span>${likeCount}</span>` : ''}
      </button>`;
  return `
    <div class="music-track${isPlaying ? ' playing' : ''}" data-idx="${i}" data-tid="${t.id}">
      <div class="music-track-num">${i + 1}</div>
      <div class="music-track-cover cover-play-wrap" onclick="toggleMusicTrack(${i})">
        ${t.cover ? `<img src="${t.cover}" alt="">` : ICONS.music}
        <div class="cover-play-overlay${isPlaying ? ' active' : ''}">
          ${isPlaying ? (isPaused ? ICONS.play : ICONS.playingAnim) : ICONS.play}
        </div>
      </div>
      <div class="music-track-info" onclick="toggleMusicTrack(${i})">
        <div class="music-track-title">${esc(t.title)}</div>
        <div class="music-track-artist"><span class="artist-link" onclick="event.stopPropagation(); showArtistPage('${esc(t.artist)}')">${esc(t.artist)}</span></div>
      </div>
      ${actionBtn}
      <div class="music-track-duration">${fmtDur(t.duration)}</div>
    </div>`;
}

function toggleMusicTrack(idx) {
  if (musicIdx === idx) {
    // Already selected — toggle play/pause
    musicToggle();
    updateMusicTrackUI();
  } else {
    playMusicTrack(idx);
  }
}

function updateMusicTrackUI() {
  document.querySelectorAll('.music-track').forEach(el => {
    const isPlaying = currentTrackId != null && el.dataset.tid === currentTrackId;
    el.classList.toggle('playing', isPlaying);
    const overlay = el.querySelector('.cover-play-overlay');
    if (overlay) {
      overlay.classList.toggle('active', isPlaying);
      if (isPlaying) {
        overlay.innerHTML = musicAudio.paused ? ICONS.play : ICONS.playingAnim;
      } else {
        overlay.innerHTML = ICONS.play;
      }
    }
  });
}

async function toggleMyMusicTrack(trackId, btn, e) {
  e && e.stopPropagation();
  if (!currentUser) { showAuthModal('login'); return; }
  try {
    const res = await api('POST', `/music/${trackId}/like`);
    btn.className = `music-like-btn${res.liked ? ' liked' : ''}`;
    btn.title = res.liked ? 'Убрать из моей музыки' : 'Добавить в мою музыку';
    btn.innerHTML = `${res.liked ? ICONS.plusAdded : ICONS.plusAdd}${res.likes > 0 ? `<span>${res.likes}</span>` : ''}`;
    // If we're looking at "Моя музыка" and just un-added a track, drop it from view
    if (musicSubTab === 'my' && !res.liked) {
      const idx = musicQueue.findIndex(t => t.id === trackId);
      if (idx >= 0) musicQueue.splice(idx, 1);
      btn.closest('.music-track')?.remove();
    }
  } catch (e) { toast(e.message, 'error'); }
}

async function deleteTrackEverywhere(trackId, e) {
  e && e.stopPropagation();
  if (!confirm('Удалить трек с платформы? Это действие нельзя отменить.')) return;
  try {
    await api('DELETE', `/music/${trackId}`);
    toast('Трек удалён', 'success');
    if (musicSubTab === 'my') loadMyMusic(); else loadMusic();
    renderProfileContent();
  } catch (e) { toast(e.message, 'error'); }
}

function playMusicTrack(idx) {
  if (idx < 0 || idx >= musicQueue.length) return;
  musicIdx = idx;
  const track = musicQueue[idx];
  currentTrackId = track.id;

  updateMusicTrackUI();

  _chatAudioPlayerDiv = null;
  _chatAudioUrl = null;
  musicAudio.src = track.url + (token ? `?token=${encodeURIComponent(token)}` : '');
  musicAudio.load();
  musicAudio.play();
  $('music-bar').style.display = '';
  $('music-bar-title').textContent = track.title;
  $('music-bar-artist').innerHTML = track.artist
    ? `<span class="artist-link" onclick="event.stopPropagation(); showArtistPage('${esc(track.artist)}')">${esc(track.artist)}</span>`
    : '';
  const coverWrap = $('music-bar-cover-wrap');
  coverWrap.innerHTML = track.cover ? `<img src="${track.cover}" alt="">` : ICONS.music;
  $('m-icon-play').style.display = 'none';
  $('m-icon-pause').style.display = '';

  updateMediaSession(track.title, track.artist || '', track.album || '', track.cover);
  updateFullPlayerUI();
}

function musicToggle() {
  if (musicAudio.paused) {
    musicAudio.play();
    $('m-icon-play').style.display = 'none';
    $('m-icon-pause').style.display = '';
  } else {
    musicAudio.pause();
    $('m-icon-play').style.display = '';
    $('m-icon-pause').style.display = 'none';
  }
  updateMusicTrackUI();
}
function musicPrev() {
  if (musicIdx > 0) playMusicTrack(musicIdx - 1);
  else if (musicRepeat === 'all') playMusicTrack(musicQueue.length - 1);
}
function musicNext() {
  if (musicShuffle) {
    const next = Math.floor(Math.random() * musicQueue.length);
    playMusicTrack(next);
  } else if (musicIdx < musicQueue.length - 1) {
    playMusicTrack(musicIdx + 1);
  } else if (musicRepeat === 'all') {
    playMusicTrack(0);
  }
}
function toggleRepeat() {
  if (musicRepeat === 'off') musicRepeat = 'all';
  else if (musicRepeat === 'all') musicRepeat = 'one';
  else musicRepeat = 'off';
  updateFullPlayerUI();
}
function toggleShuffle() {
  musicShuffle = !musicShuffle;
  updateFullPlayerUI();
}
function musicToggleMute() {
  musicAudio.muted = !musicAudio.muted;
  $('music-volume').value = musicAudio.muted ? 0 : musicAudio.volume * 100;
  if ($('fmp-volume')) $('fmp-volume').value = musicAudio.muted ? 0 : musicAudio.volume * 100;
  updateMusicVolumeBadge();
}

// ═══ Fullscreen music player ═══
function openFullPlayer() {
  musicPlayerOpen = true;
  $('full-music-player').style.display = '';
  updateFullPlayerUI();
  document.body.style.overflow = 'hidden';
  // Sync seek bar
  requestAnimationFrame(syncFullPlayerProgress);
  _initFmpSwipe();
}

function closeFullPlayer() {
  musicPlayerOpen = false;
  $('full-music-player').style.display = 'none';
  document.body.style.overflow = '';
  $('fmp-queue-panel')?.classList.remove('open');
  $('fmp-vol-popover')?.classList.remove('show');
}

function toggleFmpVolume(e) {
  e && e.stopPropagation();
  $('fmp-vol-popover').classList.toggle('show');
}

function toggleFmpQueue() {
  const panel = $('fmp-queue-panel');
  const opening = !panel.classList.contains('open');
  panel.classList.toggle('open');
  if (opening) {
    renderFullPlayerQueue();
    // Scroll the playing track into view
    setTimeout(() => panel.querySelector('.fmp-queue-item.active')?.scrollIntoView({ block: 'center' }), 60);
  }
}

// Swipe DOWN anywhere on the player sheet closes it (like VK/YT Music).
let _fmpSwipeBound = false;
function _initFmpSwipe() {
  if (_fmpSwipeBound) return;
  _fmpSwipeBound = true;
  const container = document.querySelector('.fmp-container');
  if (!container) return;
  let startY = null, startX = null, startScroll = 0;
  container.addEventListener('touchstart', (e) => {
    startY = e.touches[0].clientY;
    startX = e.touches[0].clientX;
    startScroll = container.scrollTop;
  }, { passive: true });
  container.addEventListener('touchend', (e) => {
    if (startY == null) return;
    const dy = e.changedTouches[0].clientY - startY;
    const dx = Math.abs(e.changedTouches[0].clientX - startX);
    // A confident downward swipe (not a scroll, not a horizontal pan) while
    // the sheet is at the top of its own scroll — close.
    if (dy > 90 && dx < 60 && startScroll <= 2 && container.scrollTop <= 2) {
      closeFullPlayer();
    }
    startY = null;
  }, { passive: true });
}

function updateFullPlayerUI() {
  if (!musicPlayerOpen) return;
  const track = musicQueue[musicIdx];
  if (!track) return;

  // Cover
  $('fmp-cover').innerHTML = track.cover
    ? `<img src="${track.cover}" alt="">`
    : `<svg viewBox="0 0 24 24" width="80" height="80" fill="none" stroke="currentColor" stroke-width="1"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;

  // Info
  $('fmp-title').textContent = track.title || '—';
  $('fmp-artist').innerHTML = track.artist
    ? `<span class="fmp-artist-link" onclick="showArtistPage('${esc(track.artist)}')">${esc(track.artist)}</span>`
    : '—';

  // Play/pause icons
  $('fmp-icon-play').style.display = musicAudio.paused ? '' : 'none';
  $('fmp-icon-pause').style.display = musicAudio.paused ? 'none' : '';

  // Repeat button state
  const repBtn = $('fmp-repeat');
  repBtn.classList.toggle('active', musicRepeat !== 'off');
  repBtn.title = musicRepeat === 'one' ? 'Повтор трека' : musicRepeat === 'all' ? 'Повтор очереди' : 'Повтор выкл.';
  if (musicRepeat === 'one') {
    repBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><text x="10" y="16" font-size="8" fill="currentColor" stroke="none" font-weight="bold">1</text></svg>`;
  } else {
    repBtn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>`;
  }

  // Shuffle button state
  $('fmp-shuffle').classList.toggle('active', musicShuffle);

  // Volume
  $('fmp-volume').value = musicAudio.muted ? 0 : musicAudio.volume * 100;

  // Render queue
  renderFullPlayerQueue();
}

function syncFullPlayerProgress() {
  if (!musicPlayerOpen) return;
  if (musicAudio.duration) {
    const pct = (musicAudio.currentTime / musicAudio.duration) * 100;
    $('fmp-progress-played').style.width = pct + '%';
    $('fmp-seek').value = (musicAudio.currentTime / musicAudio.duration) * 1000;
    $('fmp-time-cur').textContent = fmtDur(musicAudio.currentTime);
    $('fmp-time-dur').textContent = fmtDur(musicAudio.duration);
  }
  requestAnimationFrame(syncFullPlayerProgress);
}

function renderFullPlayerQueue() {
  const el = $('fmp-queue');
  if (!el) return;
  el.innerHTML = musicQueue.map((t, i) => `
    <div class="fmp-queue-item${i === musicIdx ? ' active' : ''}" onclick="playMusicTrack(${i}); updateFullPlayerUI()">
      <div class="fmp-queue-num">${i + 1}</div>
      <div class="fmp-queue-cover">${t.cover ? `<img src="${t.cover}" alt="">` : ICONS.music}</div>
      <div class="fmp-queue-info">
        <div class="fmp-queue-title">${esc(t.title)}</div>
        <div class="fmp-queue-artist">${esc(t.artist || '')}</div>
      </div>
      <div class="fmp-queue-dur">${fmtDur(t.duration)}</div>
    </div>
  `).join('');
}

// ═══ Artist page ═══
async function showArtistPage(artistName) {
  closeFullPlayer();
  showSection('profile');
  const page = $('profile-page');
  page.innerHTML = '<div class="loader-wrap"><div class="loader"></div></div>';
  try {
    const res = await api('GET', `/music?limit=100&search=${encodeURIComponent(artistName)}`);
    const tracks = (res.tracks || []).filter(t => t.artist && t.artist.toLowerCase() === artistName.toLowerCase());
    page.innerHTML = `
      <div class="profile-header">
        <div class="profile-avatar" style="font-size:28px">${ICONS.music}</div>
        <div class="profile-info">
          <div class="profile-display-name">${esc(artistName)}</div>
          <div class="profile-username">Исполнитель &middot; ${tracks.length} треков</div>
        </div>
      </div>
      <div style="margin-top:16px">
        ${tracks.length ? tracks.map((t, i) => `
          <div class="music-track" data-idx="${i}" onclick="playArtistTrack(${JSON.stringify(tracks.map(x=>x.id)).replace(/"/g,'&quot;')}, ${i})">
            <div class="music-track-num">${i + 1}</div>
            <div class="music-track-cover cover-play-wrap">
              ${t.cover ? `<img src="${t.cover}" alt="">` : ICONS.music}
              <div class="cover-play-overlay">${ICONS.play}</div>
            </div>
            <div class="music-track-info">
              <div class="music-track-title">${esc(t.title)}</div>
              <div class="music-track-artist">${esc(t.artist || '')}</div>
            </div>
            <div class="music-track-duration">${fmtDur(t.duration)}</div>
          </div>
        `).join('') : '<div class="empty-state"><p>Нет треков</p></div>'}
      </div>
    `;
  } catch (e) { page.innerHTML = `<div class="empty-state"><p>${esc(e.message)}</p></div>`; }
}

function playArtistTrack(trackIds, idx) {
  // Load these tracks into the main queue
  const fullTracks = trackIds.map(id => musicQueue.find(t => t.id === id)).filter(Boolean);
  if (fullTracks.length) {
    musicQueue = fullTracks;
    playMusicTrack(idx);
    // Re-render music list to sync
    const list = $('music-list');
    if (list) list.innerHTML = musicQueue.map((t, i) => renderMusicTrack(t, i)).join('');
  }
}

// ═══ Profile page ═══
let profileTab = 'upload';

async function renderProfilePage() {
  if (!currentUser) { showAuthModal('login'); location.hash = ''; return; }
  const page = $('profile-page');
  const initial = (currentUser.display_name || currentUser.username || '?')[0].toUpperCase();

  page.innerHTML = `
    <div class="profile-header">
      <div class="profile-avatar" onclick="document.getElementById('avatar-input').click()">
        ${currentUser.avatar ? `<img src="${currentUser.avatar}">` : initial}
        <div class="profile-avatar-edit">${ICONS.camera}</div>
        <input type="file" id="avatar-input" accept="image/*" style="display:none" onchange="uploadAvatar(this)">
      </div>
      <div class="profile-info">
        <div class="profile-display-name">${esc(currentUser.display_name || currentUser.username)}</div>
        <div class="profile-username">@${esc(currentUser.username)}</div>
        ${currentUser.email ? `<div class="profile-email">${esc(currentUser.email)}</div>` : ''}
      </div>
    </div>

    <div class="profile-nav">
      <button class="profile-nav-btn${profileTab === 'upload' ? ' active' : ''}" onclick="switchProfileTab('upload')">
        ${ICONS.upload} <span>Загрузить</span>
      </button>
      <button class="profile-nav-btn${profileTab === 'my-videos' ? ' active' : ''}" onclick="switchProfileTab('my-videos')">
        ${ICONS.film} <span>Мои видео</span>
      </button>
      <button class="profile-nav-btn${profileTab === 'my-music' ? ' active' : ''}" onclick="switchProfileTab('my-music')">
        ${ICONS.music} <span>Моя музыка</span>
      </button>
      <button class="profile-nav-btn" onclick="showEditProfileModal()">
        ${ICONS.edit} <span>Настроить профиль</span>
      </button>
    </div>

    <div id="profile-content"></div>
  `;

  renderProfileContent();
}

function showEditProfileModal() {
  let modal = document.getElementById('edit-profile-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'edit-profile-modal';
    modal.className = 'modal';
    document.body.appendChild(modal);
  }
  const initial = (currentUser.display_name || currentUser.username || '?')[0].toUpperCase();
  modal.innerHTML = `
    <div class="modal-content" style="max-width:400px">
      <button class="modal-close" onclick="this.closest('.modal').remove()">&times;</button>
      <h2>Настроить профиль</h2>
      <div class="auth-form" style="margin-top:16px">
        <div class="profile-avatar" style="margin:0 auto 4px" onclick="document.getElementById('ep-avatar-input').click()">
          ${currentUser.avatar ? `<img src="${currentUser.avatar}">` : initial}
          <div class="profile-avatar-edit">${ICONS.camera}</div>
          <input type="file" id="ep-avatar-input" accept="image/*" style="display:none" onchange="uploadAvatar(this)">
        </div>
        <input type="text" id="ep-name" class="input" placeholder="Имя" value="${esc(currentUser.display_name || '')}" maxlength="60">
        <input type="text" id="ep-username" class="input" placeholder="Никнейм" value="${esc(currentUser.username || '')}" maxlength="32">
        <p style="font-size:12px;color:var(--text3);margin-top:-8px">Никнейм: латиница, цифры и «_», минимум 3 символа</p>
        <button class="btn-primary" onclick="saveProfileEdits()">Сохранить</button>

        <div style="border-top:1px solid var(--border);margin-top:4px;padding-top:16px">
          <h3 style="font-size:14px;font-weight:600;margin-bottom:12px">Смена пароля</h3>
          <input type="password" id="cp-current" class="input" placeholder="Текущий пароль">
          <input type="password" id="cp-new" class="input" placeholder="Новый пароль (мин. 6 символов)">
          <input type="password" id="cp-new2" class="input" placeholder="Повторите новый пароль">
          <button class="btn-outline" onclick="doChangePassword()">Сменить пароль</button>
        </div>
      </div>
    </div>`;
  modal.classList.add('show');
  modal.onclick = e => { if (e.target === modal) modal.remove(); };
}

async function saveProfileEdits() {
  const name = $('ep-name')?.value.trim();
  const uname = $('ep-username')?.value.trim().toLowerCase();
  if (!name) return toast('Введите имя', 'error');
  if (!uname || uname.length < 3) return toast('Никнейм минимум 3 символа', 'error');
  if (!/^[a-z0-9_]+$/.test(uname)) return toast('Никнейм: только латиница, цифры и «_»', 'error');
  try {
    const updated = await api('PUT', '/auth/me', { display_name: name, username: uname });
    currentUser.display_name = updated.display_name;
    currentUser.username = updated.username;
    document.getElementById('edit-profile-modal')?.remove();
    renderAuthArea();
    renderProfilePage();
    toast('Профиль обновлён', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

function switchProfileTab(tab) {
  profileTab = tab;
  document.querySelectorAll('.profile-nav-btn').forEach(b => b.classList.remove('active'));
  document.querySelector(`.profile-nav-btn:nth-child(${tab === 'upload' ? 1 : tab === 'my-videos' ? 2 : 3})`).classList.add('active');
  renderProfileContent();
}

function renderProfileContent() {
  const container = $('profile-content');
  if (!container) return;

  if (profileTab === 'upload') {
    renderUploadSection(container);
  } else if (profileTab === 'my-videos') {
    loadMyContent('videos', container);
  } else if (profileTab === 'my-music') {
    loadMyContent('music', container);
  }
}

function renderUploadSection(container) {
  container.innerHTML = `
    <div class="upload-area">
      <div class="drop-zone" id="drop-zone">
        ${ICONS.upload}
        <p>Перетащите файлы сюда или <span class="link" onclick="document.getElementById('file-input').click()">выберите</span></p>
        <p style="font-size:12px;color:var(--text3);margin-top:4px">Видео и аудио — любое количество, загружаются параллельно</p>
        <input type="file" id="file-input" accept="video/*,audio/*" multiple style="display:none">
      </div>
      <div class="url-import-row">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0;color:var(--text3)"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
        <input type="text" id="import-url-input" class="input" placeholder="Или вставьте ссылку (YouTube и т.п.) — скачается в лучшем качестве"
               onkeydown="if(event.key==='Enter')importVideoUrl()">
        <button class="btn-primary" id="import-url-btn" onclick="importVideoUrl()">Импорт</button>
      </div>
      <div id="upload-queue"></div>
    </div>
  `;
  setupDropZone();
  renderUploadQueue();
}

async function importVideoUrl() {
  const input = $('import-url-input');
  const btn = $('import-url-btn');
  const url = (input?.value || '').trim();
  if (!url) { toast('Вставьте ссылку на видео', 'info'); return; }
  if (!/^https?:\/\//i.test(url)) { toast('Ссылка должна начинаться с http(s)://', 'error'); return; }
  btn.disabled = true;
  btn.textContent = '...';
  try {
    const res = await api('POST', '/videos/import-url', { url });
    input.value = '';
    toast('Скачивание началось — видео появится в «Мои видео» после загрузки', 'success');
    // Show it in the processing list right away and track its progress
    const q = {
      id: 'url_' + res.id,
      file: null,
      type: 'video',
      title: url,
      status: 'processing',
      progress: 100,
      error: '',
      resultId: res.id,
      isUrlImport: true,
    };
    uploadQueue.push(q);
    renderUploadQueue();
    pollQueueVideoStatus(q);
  } catch (e) {
    toast(e.message || 'Не удалось начать импорт', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Импорт';
  }
}

function setupDropZone() {
  const dz = $('drop-zone');
  const fi = $('file-input');
  if (!dz || !fi) return;

  dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', e => {
    e.preventDefault(); dz.classList.remove('dragover');
    if (e.dataTransfer.files.length) addFilesToQueue(e.dataTransfer.files);
  });
  fi.addEventListener('change', () => {
    if (fi.files.length) addFilesToQueue(fi.files);
    fi.value = '';
  });
}

function addFilesToQueue(fileList) {
  for (const file of fileList) {
    const type = detectMediaType(file);
    const name = file.name.replace(/\.[^.]+$/, '');
    let title = name, artist = '', album = '';
    if (type === 'music' && name.includes(' - ')) {
      const parts = name.split(' - ', 2);
      artist = parts[0].trim();
      title = parts[1].trim();
    }
    uploadQueue.push({
      id: Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      file,
      type,
      title,
      artist,
      album,
      desc: '',
      status: 'pending',
      progress: 0,
      error: '',
      resultId: null,
    });
  }
  renderUploadQueue();
}

function renderUploadQueue() {
  const container = $('upload-queue');
  if (!container) return;
  if (!uploadQueue.length) { container.innerHTML = ''; return; }

  const hasReady = uploadQueue.some(q => q.status === 'pending');

  container.innerHTML = `
    ${hasReady ? `<div class="upload-queue-actions">
      <button class="btn-primary" onclick="startAllUploads()">Загрузить всё (${uploadQueue.filter(q=>q.status==='pending').length})</button>
      <button class="btn-outline" onclick="clearDoneUploads()">Очистить завершённые</button>
    </div>` : `<div class="upload-queue-actions">
      <button class="btn-outline" onclick="clearDoneUploads()">Очистить завершённые</button>
    </div>`}
    <div class="upload-queue-list">
      ${uploadQueue.map(q => renderQueueItem(q)).join('')}
    </div>
  `;
}

function renderQueueItem(q) {
  const typeIcon = q.type === 'video' ? ICONS.film : ICONS.music;
  const typeLabel = q.type === 'video' ? 'Видео' : 'Музыка';

  let statusHtml = '';
  let statusClass = '';
  if (q.status === 'pending') {
    statusClass = 'pending';
    statusHtml = `<span class="uq-status-text">Ожидает</span>`;
  } else if (q.status === 'uploading') {
    statusClass = 'uploading';
    statusHtml = `
      <div class="uq-progress-wrap">
        <div class="uq-progress-bar" style="width:${q.progress}%"></div>
      </div>
      <span class="uq-progress-pct">${q.progress}%</span>
    `;
  } else if (q.status === 'processing') {
    statusClass = 'processing';
    statusHtml = `<span class="uq-status-text uq-processing">Обработка...</span>`;
  } else if (q.status === 'done') {
    statusClass = 'done';
    statusHtml = `<span class="uq-status-text uq-done">${ICONS.check} Готово${q.resultId ? ` <a href="#watch/${q.resultId}">Смотреть</a>` : ''}</span>`;
  } else if (q.status === 'error') {
    statusClass = 'error';
    statusHtml = `<span class="uq-status-text uq-error">${ICONS.x} ${esc(q.error)}</span>`;
  }

  const editable = q.status === 'pending';

  return `
    <div class="uq-item ${statusClass}" data-qid="${q.id}">
      <div class="uq-item-header">
        <div class="uq-type-badge ${q.type}">${typeIcon} ${typeLabel}</div>
        <div class="uq-filename">${q.file ? `${esc(q.file.name)} <span class="uq-filesize">(${fmtSize(q.file.size)})</span>` : esc(q.title || 'Импорт по ссылке')}</div>
        ${editable ? `<button class="uq-remove" onclick="removeFromQueue('${q.id}')" title="Удалить">${ICONS.x}</button>` : ''}
      </div>
      ${editable ? `
        <div class="uq-fields">
          <input type="text" class="input uq-input" placeholder="Название" value="${esc(q.title)}" onchange="updateQueueField('${q.id}','title',this.value)">
          ${q.type === 'video' ? `
            <input type="text" class="input uq-input" placeholder="Описание" value="${esc(q.desc)}" onchange="updateQueueField('${q.id}','desc',this.value)">
            <input type="text" class="input uq-input" placeholder="Теги (через запятую)" value="${esc(q.tags || '')}" onchange="updateQueueField('${q.id}','tags',this.value)">
            <select class="input visibility-select" onchange="updateQueueField('${q.id}','visibility',this.value)">
              <option value="public"${(q.visibility || 'public') === 'public' ? ' selected' : ''}>Публичное</option>
              <option value="auth_only"${q.visibility === 'auth_only' ? ' selected' : ''}>Только авторизованным</option>
              <option value="link_only"${q.visibility === 'link_only' ? ' selected' : ''}>Только по ссылке</option>
            </select>
          ` : `
            <input type="text" class="input uq-input" placeholder="Исполнитель" value="${esc(q.artist)}" onchange="updateQueueField('${q.id}','artist',this.value)">
            <input type="text" class="input uq-input" placeholder="Альбом" value="${esc(q.album)}" onchange="updateQueueField('${q.id}','album',this.value)">
          `}
        </div>
      ` : ''}
      <div class="uq-status ${statusClass}">${statusHtml}</div>
    </div>
  `;
}

function updateQueueField(id, field, value) {
  const q = uploadQueue.find(q => q.id === id);
  if (q) q[field] = value;
}

function removeFromQueue(id) {
  uploadQueue = uploadQueue.filter(q => q.id !== id);
  renderUploadQueue();
}

function clearDoneUploads() {
  uploadQueue = uploadQueue.filter(q => q.status !== 'done' && q.status !== 'error');
  renderUploadQueue();
}

// ═══ PARALLEL uploads ═══
async function startAllUploads() {
  const pending = uploadQueue.filter(q => q.status === 'pending');
  // Upload all simultaneously
  const promises = pending.map(q => uploadSingleFile(q));
  await Promise.allSettled(promises);
  loadVideos();
  loadMusic();
}

async function uploadSingleFile(q) {
  if (!token) { showAuthModal('login'); return; }
  if (!q.title.trim()) q.title = q.file.name.replace(/\.[^.]+$/, '');

  q.status = 'uploading';
  q.progress = 0;
  renderUploadQueue();

  const form = new FormData();
  form.append('file', q.file);
  form.append('title', q.title.trim());

  if (q.type === 'video') {
    form.append('description', q.desc.trim());
    if (q.visibility) form.append('visibility', q.visibility);
    if (q.tags) form.append('tags', q.tags.trim());
  } else {
    form.append('artist', q.artist.trim());
    form.append('album', q.album.trim());
  }

  const endpoint = q.type === 'video' ? '/videos/upload' : '/music/upload';

  try {
    const result = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', endpoint);
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

      xhr.upload.addEventListener('progress', e => {
        if (e.lengthComputable) {
          q.progress = Math.round(e.loaded / e.total * 100);
          const el = document.querySelector(`[data-qid="${q.id}"] .uq-progress-bar`);
          const pct = document.querySelector(`[data-qid="${q.id}"] .uq-progress-pct`);
          if (el) el.style.width = q.progress + '%';
          if (pct) pct.textContent = q.progress + '%';
        }
      });

      xhr.addEventListener('load', () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve(JSON.parse(xhr.responseText));
        else {
          try { reject(new Error(JSON.parse(xhr.responseText).detail)); }
          catch { reject(new Error('Ошибка загрузки')); }
        }
      });
      xhr.addEventListener('error', () => reject(new Error('Ошибка сети')));
      xhr.send(form);
    });

    if (q.type === 'video') {
      q.status = 'processing';
      q.resultId = result.id;
      renderUploadQueue();
      pollQueueVideoStatus(q);
    } else {
      q.status = 'done';
      renderUploadQueue();
    }
  } catch (e) {
    q.status = 'error';
    q.error = e.message;
    renderUploadQueue();
  }
}

async function pollQueueVideoStatus(q) {
  let done = false;
  while (!done) {
    await new Promise(r => setTimeout(r, 3000));
    try {
      const s = await api('GET', `/videos/${q.resultId}/status`);
      if (s.status === 'ready') {
        q.status = 'done';
        done = true;
        renderUploadQueue();
        loadVideos();
      } else if (s.status === 'error') {
        q.status = 'error';
        q.error = 'Не удалось скачать/обработать';
        done = true;
        renderUploadQueue();
      } else if (s.status === 'transcoding' || s.transcode_current) {
        const el = document.querySelector(`[data-qid="${q.id}"] .uq-processing`);
        if (el) el.textContent = s.transcode_current || 'Обработка...';
      }
    } catch { done = true; q.status = 'error'; q.error = 'Потеряно соединение'; renderUploadQueue(); }
  }
}

async function uploadAvatar(input) {
  if (!input.files.length) return;
  try {
    const form = new FormData();
    form.append('file', input.files[0]);
    const res = await api('POST', '/auth/avatar', form, true);
    currentUser.avatar = res.avatar;
    renderAuthArea();
    if (document.getElementById('edit-profile-modal')) {
      showEditProfileModal(); // refresh the open modal's avatar preview
    } else {
      renderProfilePage();
    }
    toast('Аватар обновлён', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function loadMyContent(type, container) {
  if (!container) container = $('profile-content');
  if (!container) return;
  container.innerHTML = '<div class="loader-wrap"><div class="loader"></div></div>';

  try {
    if (type === 'videos') {
      const res = await api('GET', '/videos?limit=50');
      const myVideos = res.videos.filter(v => v.uploader_id === currentUser.id);

      const processingVideos = uploadQueue
        .filter(q => q.type === 'video' && (q.status === 'processing' || q.status === 'uploading') && q.resultId)
        .map(q => ({
          id: q.resultId,
          title: q.title,
          status: q.status === 'processing' ? 'transcoding' : 'uploading',
          created_at: new Date().toISOString(),
          views: 0,
          _fromQueue: true,
        }))
        .filter(pv => !myVideos.some(mv => mv.id === pv.id));

      const allMyVideos = [...processingVideos, ...myVideos];

      if (!allMyVideos.length) {
        container.innerHTML = `<div class="empty-state"><p>Вы пока не загрузили видео</p></div>`;
      } else {
        container.innerHTML = allMyVideos.map(v => {
          const status = v.status || 'ready';
          const statusLabel = status === 'ready' ? 'Готово' : status === 'transcoding' ? 'Обработка...' : status === 'uploading' ? 'Загрузка...' : status;
          const statusClass = status === 'ready' ? 'status-ready' : 'status-processing';
          const clickable = status === 'ready';
          const vis = v.visibility || 'public';
          const visBadge = vis === 'auth_only' ? `<span class="visibility-badge">${ICONS.lock} Авториз.</span>` :
                           vis === 'link_only' ? `<span class="visibility-badge">${ICONS.link} По ссылке</span>` : '';
          return `
          <div class="my-video-item${clickable ? '' : ' my-video-processing'}" ${clickable ? `onclick="navigate('watch','${v.id}')"` : ''}>
            <div class="my-video-thumb">
              ${v.thumbnail ? `<img src="${v.thumbnail}" alt="">` : `<div class="my-video-thumb-placeholder">${status !== 'ready' ? '<div class="loader-small"></div>' : ''}</div>`}
            </div>
            <div class="my-video-info">
              <div class="my-video-title">${esc(v.title)} ${visBadge}</div>
              <div class="my-video-meta">
                ${fmtViews(v.views || 0)} просм. &middot; ${fmtDate(v.created_at)}
                &middot; <span class="my-video-status-badge ${statusClass}">${statusLabel}</span>
              </div>
            </div>
            ${clickable ? `<button class="edit-btn" onclick="event.stopPropagation(); showEditVideoModal('${v.id}')" title="Редактировать">${ICONS.edit}</button>` : ''}
            <button class="edit-btn" onclick="event.stopPropagation(); deleteMyVideo('${v.id}')" title="Удалить" style="color:var(--text3)">${ICONS.delete || '🗑'}</button>
          </div>`;
        }).join('');
      }
    } else {
      const res = await api('GET', '/music?limit=100');
      const myTracks = res.tracks.filter(t => t.uploader_id === currentUser.id);
      if (!myTracks.length) {
        container.innerHTML = '<div class="empty-state"><p>Вы пока не загрузили музыку</p></div>';
      } else {
        container.innerHTML = myTracks.map((t, i) => {
          const globalIdx = musicQueue.findIndex(mt => mt.id === t.id);
          const isPlaying = globalIdx >= 0 && musicIdx === globalIdx;
          const isPaused = isPlaying && musicAudio.paused;
          return `
          <div class="music-track${isPlaying ? ' playing' : ''}" data-idx="${i}" data-track-id="${t.id}">
            <div class="music-track-num">${i + 1}</div>
            <div class="music-track-cover cover-play-wrap" onclick="playMyTrack('${t.id}')">
              ${t.cover ? `<img src="${t.cover}" alt="">` : ICONS.music}
              <div class="cover-play-overlay${isPlaying ? ' active' : ''}">
                ${isPlaying ? (isPaused ? ICONS.play : ICONS.playingAnim) : ICONS.play}
              </div>
            </div>
            <div class="music-track-info" onclick="playMyTrack('${t.id}')">
              <div class="music-track-title">${esc(t.title)}</div>
              <div class="music-track-artist">${esc(t.artist)}</div>
            </div>
            <button class="edit-btn" onclick="event.stopPropagation(); showEditMusicModal('${t.id}')" title="Редактировать">
              ${ICONS.edit}
            </button>
            <button class="music-like-btn" onclick="deleteMyTrack('${t.id}')" title="Удалить">
              ${ICONS.delete}
            </button>
            <div class="music-track-duration">${fmtDur(t.duration)}</div>
          </div>`;
        }).join('');
      }
    }
  } catch (e) { container.innerHTML = `<div class="empty-state"><p>Ошибка: ${esc(e.message)}</p></div>`; }
}

async function playMyTrack(trackId) {
  const globalIdx = musicQueue.findIndex(t => t.id === trackId);
  if (globalIdx >= 0) {
    playMusicTrack(globalIdx);
    return;
  }
  try {
    const track = await api('GET', `/music/${trackId}`);
    musicQueue = [track];
    musicIdx = 0;
    currentTrackId = track.id;
    const t = track;
    musicAudio.src = t.url + (token ? `?token=${encodeURIComponent(token)}` : '');
    musicAudio.load();
    musicAudio.play();
    $('music-bar').style.display = '';
    $('music-bar-title').textContent = t.title;
    $('music-bar-artist').innerHTML = t.artist
      ? `<span class="artist-link" onclick="event.stopPropagation(); showArtistPage('${esc(t.artist)}')">${esc(t.artist)}</span>`
      : '';
    const coverWrap = $('music-bar-cover-wrap');
    coverWrap.innerHTML = t.cover ? `<img src="${t.cover}" alt="">` : ICONS.music;
    $('m-icon-play').style.display = 'none';
    $('m-icon-pause').style.display = '';
    updateMediaSession(t.title, t.artist || '', t.album || '', t.cover);
    updateFullPlayerUI();
  } catch (e) { toast(e.message, 'error'); }
}

async function deleteMyVideo(videoId) {
  if (!confirm('Удалить видео?')) return;
  try {
    await api('DELETE', `/videos/${videoId}`);
    toast('Видео удалено', 'success');
    loadVideos();
    renderProfileContent();
  } catch (e) { toast(e.message, 'error'); }
}

async function deleteMyTrack(trackId) {
  if (!confirm('Удалить трек?')) return;
  try {
    await api('DELETE', `/music/${trackId}`);
    toast('Трек удалён', 'success');
    loadMusic();
    renderProfileContent();
  } catch (e) { toast(e.message, 'error'); }
}

// ═══ Edit Video Modal ═══
async function showEditVideoModal(videoId) {
  try {
    const v = await api('GET', `/videos/${videoId}`);
    const modal = document.createElement('div');
    modal.className = 'modal show';
    modal.id = 'edit-video-modal';
    modal.onclick = e => { if (e.target === modal) modal.remove(); };

    const visibilityOptions = [
      { value: 'public', label: 'Публичное' },
      { value: 'auth_only', label: 'Только авторизованным' },
      { value: 'link_only', label: 'Только по ссылке' },
    ];

    modal.innerHTML = `
      <div class="modal-content" style="max-width:500px">
        <button class="modal-close" onclick="this.closest('.modal').remove()">&times;</button>
        <h2>Редактировать видео</h2>
        <div class="edit-form">
          <div class="edit-field">
            <label>Название</label>
            <input type="text" class="input" id="edit-v-title" value="${esc(v.title)}">
          </div>
          <div class="edit-field">
            <label>Описание</label>
            <textarea class="input" id="edit-v-desc" rows="3">${esc(v.description || '')}</textarea>
          </div>
          <div class="edit-field">
            <label>Теги (через запятую)</label>
            <input type="text" class="input" id="edit-v-tags" value="${esc((v.tags || []).join(', '))}">
          </div>
          <div class="edit-field">
            <label>Видимость</label>
            <select class="input visibility-select" id="edit-v-visibility" onchange="toggleShareLink('${v.id}', this.value)">
              ${visibilityOptions.map(o => `<option value="${o.value}"${v.visibility === o.value ? ' selected' : ''}>${o.label}</option>`).join('')}
            </select>
          </div>
          <div class="edit-field">
            <label>Обложка</label>
            <div class="edit-thumb-upload" id="edit-v-thumb-area" onclick="document.getElementById('edit-v-thumb-input').click()">
              ${v.thumbnail ? `<img src="${v.thumbnail}" id="edit-v-thumb-preview">` : '<span>Нажмите, чтобы выбрать изображение</span>'}
              <input type="file" id="edit-v-thumb-input" accept="image/*" style="display:none" onchange="previewEditThumb(this, 'edit-v-thumb-area')">
            </div>
          </div>
          <div id="share-link-container" class="share-link-box" style="display:${v.visibility === 'link_only' ? 'flex' : 'none'}">
            <span id="share-link-text">Загрузка...</span>
            <button class="btn-outline" onclick="copyShareLink()" id="copy-share-btn">${ICONS.copy} Скопировать ссылку</button>
          </div>
          <button class="btn-primary" onclick="saveEditVideo('${v.id}')">Сохранить</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    if (v.visibility === 'link_only') loadShareLink(v.id);
  } catch (e) { toast(e.message, 'error'); }
}

function previewEditThumb(input, areaId) {
  if (!input.files.length) return;
  const reader = new FileReader();
  reader.onload = e => {
    const area = document.getElementById(areaId);
    area.innerHTML = `<img src="${e.target.result}" id="edit-v-thumb-preview"><input type="file" id="edit-v-thumb-input" accept="image/*" style="display:none" onchange="previewEditThumb(this, '${areaId}')">`;
  };
  reader.readAsDataURL(input.files[0]);
}

async function toggleShareLink(videoId, visibility) {
  const container = document.getElementById('share-link-container');
  if (visibility === 'link_only') {
    container.style.display = 'flex';
    loadShareLink(videoId);
  } else {
    container.style.display = 'none';
  }
}

async function loadShareLink(videoId) {
  try {
    const res = await api('GET', `/videos/${videoId}/share`);
    const link = `${window.location.origin}/#watch/${videoId}?share=${res.share_token}`;
    document.getElementById('share-link-text').textContent = link;
    document.getElementById('share-link-text').dataset.link = link;
  } catch (e) {
    document.getElementById('share-link-text').textContent = 'Ссылка будет доступна после сохранения';
  }
}

async function copyShareLink() {
  const link = document.getElementById('share-link-text').dataset.link;
  if (link) {
    await navigator.clipboard.writeText(link);
    toast('Ссылка скопирована', 'success');
  }
}

async function saveEditVideo(videoId) {
  try {
    const form = new FormData();
    form.append('title', document.getElementById('edit-v-title').value.trim());
    form.append('description', document.getElementById('edit-v-desc').value.trim());
    form.append('tags', document.getElementById('edit-v-tags').value.trim());
    form.append('visibility', document.getElementById('edit-v-visibility').value);
    const thumbInput = document.getElementById('edit-v-thumb-input');
    if (thumbInput && thumbInput.files.length) {
      form.append('thumbnail', thumbInput.files[0]);
    }
    await api('PATCH', `/videos/${videoId}`, form, true);
    toast('Видео обновлено', 'success');
    const modal = document.getElementById('edit-video-modal');
    if (modal) modal.remove();
    loadVideos();
    if (profileTab === 'my-videos') renderProfileContent();
  } catch (e) { toast(e.message, 'error'); }
}

// ═══ Edit Music Modal ═══
async function showEditMusicModal(trackId) {
  try {
    const t = await api('GET', `/music/${trackId}`);
    const modal = document.createElement('div');
    modal.className = 'modal show';
    modal.id = 'edit-music-modal';
    modal.onclick = e => { if (e.target === modal) modal.remove(); };

    modal.innerHTML = `
      <div class="modal-content" style="max-width:500px">
        <button class="modal-close" onclick="this.closest('.modal').remove()">&times;</button>
        <h2>Редактировать трек</h2>
        <div class="edit-form">
          <div class="edit-field">
            <label>Название</label>
            <input type="text" class="input" id="edit-m-title" value="${esc(t.title)}">
          </div>
          <div class="edit-field">
            <label>Исполнитель</label>
            <input type="text" class="input" id="edit-m-artist" value="${esc(t.artist || '')}">
          </div>
          <div class="edit-field">
            <label>Альбом</label>
            <input type="text" class="input" id="edit-m-album" value="${esc(t.album || '')}">
          </div>
          <div class="edit-field">
            <label>Обложка</label>
            <div class="edit-thumb-upload" id="edit-m-cover-area" onclick="document.getElementById('edit-m-cover-input').click()">
              ${t.cover ? `<img src="${t.cover}" id="edit-m-cover-preview">` : '<span>Нажмите, чтобы выбрать изображение</span>'}
              <input type="file" id="edit-m-cover-input" accept="image/*" style="display:none" onchange="previewEditCover(this)">
            </div>
          </div>
          <button class="btn-primary" onclick="saveEditMusic('${t.id}')">Сохранить</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  } catch (e) { toast(e.message, 'error'); }
}

function previewEditCover(input) {
  if (!input.files.length) return;
  const reader = new FileReader();
  reader.onload = e => {
    const area = document.getElementById('edit-m-cover-area');
    area.innerHTML = `<img src="${e.target.result}" id="edit-m-cover-preview"><input type="file" id="edit-m-cover-input" accept="image/*" style="display:none" onchange="previewEditCover(this)">`;
  };
  reader.readAsDataURL(input.files[0]);
}

async function saveEditMusic(trackId) {
  try {
    const form = new FormData();
    form.append('title', document.getElementById('edit-m-title').value.trim());
    form.append('artist', document.getElementById('edit-m-artist').value.trim());
    form.append('album', document.getElementById('edit-m-album').value.trim());
    const coverInput = document.getElementById('edit-m-cover-input');
    if (coverInput && coverInput.files.length) {
      form.append('cover', coverInput.files[0]);
    }
    await api('PATCH', `/music/${trackId}`, form, true);
    toast('Трек обновлён', 'success');
    const modal = document.getElementById('edit-music-modal');
    if (modal) modal.remove();
    loadMusic();
    if (profileTab === 'my-music') renderProfileContent();
  } catch (e) { toast(e.message, 'error'); }
}

// ═══ Event listeners ═══
function setupEventListeners() {
  $('search-input').addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });

  const video = $('video-el');
  let _lastPosSave = 0;
  video.addEventListener('timeupdate', () => {
    if (!video.duration) return;
    // Remember position (throttled) so the video can be resumed later
    if (Date.now() - _lastPosSave > 5000 && currentVideoId) {
      _lastPosSave = Date.now();
      saveWatchPos(currentVideoId, video.currentTime, video.duration);
    }
    const pct = (video.currentTime / video.duration) * 100;
    $('progress-played').style.width = pct + '%';
    $('progress-thumb').style.left = pct + '%';
    $('progress-seek').value = (video.currentTime / video.duration) * 1000;
    $('time-display').textContent = `${fmtDur(video.currentTime)} / ${fmtDur(video.duration)}`;
    if (miniPlayerActive) {
      $('mini-progress-played').style.width = pct + '%';
      $('mini-progress-seek').value = (video.currentTime / video.duration) * 1000;
      $('mini-time').textContent = `${fmtDur(video.currentTime)} / ${fmtDur(video.duration)}`;
    }
  });
  video.addEventListener('progress', () => {
    if (!video.duration || !video.buffered.length) return;
    $('progress-buffer').style.width = (video.buffered.end(video.buffered.length - 1) / video.duration * 100) + '%';
  });

  // Buffering spinner — show while the video is stalled waiting for data
  video.addEventListener('waiting', () => { $('buffer-spinner').style.display = ''; });
  ['playing', 'canplay', 'seeked'].forEach(ev =>
    video.addEventListener(ev, () => { $('buffer-spinner').style.display = 'none'; }));

  // YouTube-style hover tooltip + scrubbing state on the progress bar
  const barWrap = $('progress-bar-wrap');
  const tooltip = $('progress-tooltip');
  const posToTime = (clientX) => {
    const r = barWrap.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    return { frac, time: frac * (video.duration || 0) };
  };
  const moveTooltip = (clientX) => {
    const { frac, time } = posToTime(clientX);
    const r = barWrap.getBoundingClientRect();
    // Keep the tooltip from sliding past the bar's edges
    const px = Math.max(24, Math.min(r.width - 24, frac * r.width));
    tooltip.style.left = px + 'px';
    tooltip.textContent = fmtDur(time);
  };
  barWrap.addEventListener('pointermove', e => moveTooltip(e.clientX));
  $('progress-seek').addEventListener('pointerdown', e => { barWrap.classList.add('scrubbing'); moveTooltip(e.clientX); });
  document.addEventListener('pointerup', () => barWrap.classList.remove('scrubbing'));

  // Mini player seek bar
  $('mini-progress-seek').addEventListener('input', e => {
    if (video.duration) video.currentTime = (e.target.value / 1000) * video.duration;
  });
  const _syncCenterToggle = (paused) => {
    $('player-container')?.classList.toggle('is-paused', paused);
    const cp = $('center-icon-play'), cz = $('center-icon-pause');
    if (cp) cp.style.display = paused ? '' : 'none';
    if (cz) cz.style.display = paused ? 'none' : '';
  };

  video.addEventListener('ended', () => {
    $('icon-play').style.display = ''; $('icon-pause').style.display = 'none'; $('play-overlay').classList.remove('hidden');
    _syncCenterToggle(true);
    if (currentVideoId) clearWatchPos(currentVideoId); // watched to the end
    // The video is over — if it interrupted music, pick the music back up
    if (_musicPausedByVideo) {
      _musicPausedByVideo = false;
      if (musicAudio.src && !recommendationList.length) musicAudio.play().catch(() => {});
    }
    // Auto-play next recommendation
    if (recommendationList.length) navigateNextVideo();
  });
  video.addEventListener('play', () => {
    $('icon-play').style.display = 'none'; $('icon-pause').style.display = '';
    $('play-overlay').classList.add('hidden');
    _syncCenterToggle(false);
    // Video and music must never play together — pause the music and
    // remember we did, so it can resume when the video finishes.
    if (musicAudio.src && !musicAudio.paused) {
      _musicPausedByVideo = true;
      musicAudio.pause();
      $('m-icon-play').style.display = '';
      $('m-icon-pause').style.display = 'none';
    }
    if (miniPlayerActive) {
      $('mini-icon-play').style.display = 'none';
      $('mini-icon-pause').style.display = '';
    }
  });
  video.addEventListener('pause', () => {
    $('icon-play').style.display = ''; $('icon-pause').style.display = 'none';
    _syncCenterToggle(true);
    if (miniPlayerActive) {
      $('mini-icon-play').style.display = '';
      $('mini-icon-pause').style.display = 'none';
    }
  });

  $('progress-seek').addEventListener('input', e => { if (video.duration) video.currentTime = (e.target.value / 1000) * video.duration; });
  $('volume-slider').addEventListener('input', e => {
    video.volume = e.target.value / 100;
    video.muted = false;
    $('icon-vol').style.display = '';
    $('icon-mute').style.display = 'none';
    updateVideoVolumeBadge();
  });

  musicAudio.addEventListener('timeupdate', () => {
    if (!musicAudio.duration) return;
    const pct = (musicAudio.currentTime / musicAudio.duration) * 100;
    $('music-bar-played').style.width = pct + '%';
    $('music-bar-seek').value = (musicAudio.currentTime / musicAudio.duration) * 1000;
    $('music-bar-time').textContent = `${fmtDur(musicAudio.currentTime)} / ${fmtDur(musicAudio.duration)}`;
    _updateCapProgress();
  });
  musicAudio.addEventListener('ended', () => {
    _updateCapUI();
    if (musicRepeat === 'one') {
      musicAudio.currentTime = 0;
      musicAudio.play();
    } else {
      musicNext();
    }
  });
  musicAudio.addEventListener('play', () => {
    // Music started — stop the video if one is playing (never both at once)
    const v = $('video-el');
    if (v && !v.paused) { _musicPausedByVideo = false; v.pause(); }
    updateMusicTrackUI(); updateFullPlayerUI(); _updateCapUI();
  });
  musicAudio.addEventListener('pause', () => { updateMusicTrackUI(); updateFullPlayerUI(); _updateCapUI(); });

  $('music-bar-seek').addEventListener('input', e => { if (musicAudio.duration) musicAudio.currentTime = (e.target.value / 1000) * musicAudio.duration; });
  $('music-volume').addEventListener('input', e => {
    musicAudio.volume = e.target.value / 100;
    musicAudio.muted = false;
    if ($('fmp-volume')) $('fmp-volume').value = e.target.value;
    updateMusicVolumeBadge();
  });
  // Fullscreen player seek + volume
  $('fmp-seek').addEventListener('input', e => { if (musicAudio.duration) musicAudio.currentTime = (e.target.value / 1000) * musicAudio.duration; });
  $('fmp-volume').addEventListener('input', e => {
    musicAudio.volume = e.target.value / 100;
    musicAudio.muted = false;
    $('music-volume').value = e.target.value;
    updateMusicVolumeBadge();
  });

  document.addEventListener('keydown', e => {
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
    const watchSection = $('section-watch');
    if (!watchSection || !watchSection.classList.contains('active')) return;
    switch (e.key) {
      case ' ': case 'k': e.preventDefault(); togglePlay(); break;
      case 'ArrowLeft': e.preventDefault(); skipTime(-10); showTapFeedback($('player-container'), 'rewind'); break;
      case 'ArrowRight': e.preventDefault(); skipTime(10); showTapFeedback($('player-container'), 'forward'); break;
      case 'ArrowUp': e.preventDefault(); video.volume = Math.min(1, video.volume + 0.1); $('volume-slider').value = video.volume * 100; updateVideoVolumeBadge(); break;
      case 'ArrowDown': e.preventDefault(); video.volume = Math.max(0, video.volume - 0.1); $('volume-slider').value = video.volume * 100; updateVideoVolumeBadge(); break;
      case 'f': e.preventDefault(); toggleFullscreen(); break;
      case 'm': e.preventDefault(); toggleMute(); break;
      case '<': case ',': e.preventDefault(); stepSpeed(-1); break;
      case '>': case '.': e.preventDefault(); stepSpeed(1); break;
    }
  });

  document.addEventListener('click', e => {
    if (!e.target.closest('.quality-selector')) {
      $('quality-menu').classList.remove('show');
      $('speed-menu')?.classList.remove('show');
    }
    if (!e.target.closest('.user-menu')) closeUserMenu();
  });

  // Click outside watch section to minimize to mini player
  document.addEventListener('click', e => {
    // If the clicked element was re-rendered away by its own handler (e.g. a
    // speed-menu option — setSpeed rebuilds that menu), it's detached by the
    // time the click bubbles here, closest() finds nothing, and this handler
    // wrongly decided "clicked empty space" and minimized the video.
    if (!e.target.isConnected) return;
    const watchSection = $('section-watch');
    if (!watchSection || !watchSection.classList.contains('active')) return;
    if (!currentVideoId) return;
    const video = $('video-el');
    if (!video || (video.paused && !video.currentTime)) return;

    // Check if click is outside the player and watch info
    const playerContainer = $('player-container');
    const watchInfo = $('watch-info');
    const recsSection = document.getElementById('recommendations-section');
    if (e.target.closest('.player-container') || e.target.closest('.watch-info') || e.target.closest('.recommendations') || e.target.closest('.modal') || e.target.closest('.quality-menu') || e.target.closest('#header') || e.target.closest('#nav-tabs') || e.target.closest('.music-bar') || e.target.closest('.mini-player')) return;

    // Clicked on empty space — activate mini player
    activateMiniPlayer();
    location.hash = '';
    showSection(currentTab === 'music' ? 'music' : currentTab === 'chats' ? 'chats' : 'video');
  });
}

// ═══ Media Session API ═══
function updateMediaSession(title, artist, album, artworkUrl) {
  if (!('mediaSession' in navigator)) return;
  const artwork = [];
  if (artworkUrl) {
    const absUrl = artworkUrl.startsWith('http') ? artworkUrl : window.location.origin + artworkUrl;
    artwork.push(
      { src: absUrl, sizes: '96x96', type: 'image/jpeg' },
      { src: absUrl, sizes: '128x128', type: 'image/jpeg' },
      { src: absUrl, sizes: '192x192', type: 'image/jpeg' },
      { src: absUrl, sizes: '256x256', type: 'image/jpeg' },
      { src: absUrl, sizes: '384x384', type: 'image/jpeg' },
      { src: absUrl, sizes: '512x512', type: 'image/jpeg' },
    );
  }
  navigator.mediaSession.metadata = new MediaMetadata({
    title: title || "Kotik's Messenger",
    artist: artist || '',
    album: album || "Kotik's Messenger",
    artwork,
  });

  try {
    navigator.mediaSession.setActionHandler('play', () => {
      if (musicAudio.src && !musicAudio.paused) return;
      if (musicAudio.src && musicAudio.paused) { musicToggle(); return; }
      const v = $('video-el');
      if (v && v.src) togglePlay();
    });
    navigator.mediaSession.setActionHandler('pause', () => {
      if (musicAudio.src && !musicAudio.paused) { musicToggle(); return; }
      const v = $('video-el');
      if (v && !v.paused) togglePlay();
    });
    navigator.mediaSession.setActionHandler('previoustrack', () => { musicPrev(); });
    navigator.mediaSession.setActionHandler('nexttrack', () => { musicNext(); });
    navigator.mediaSession.setActionHandler('seekbackward', () => {
      if (musicAudio.src && musicAudio.duration) { musicAudio.currentTime = Math.max(0, musicAudio.currentTime - 10); return; }
      skipTime(-10);
    });
    navigator.mediaSession.setActionHandler('seekforward', () => {
      if (musicAudio.src && musicAudio.duration) { musicAudio.currentTime = Math.min(musicAudio.duration, musicAudio.currentTime + 10); return; }
      skipTime(10);
    });
  } catch (e) { /* some actions may not be supported */ }
}

// ═══ Info badge (circle + popup) ═══
function createInfoBadge() {
  const badge = document.createElement('div');
  badge.className = 'info-badge-circle';
  badge.innerHTML = ICONS.info;
  badge.onclick = toggleInfoPopup;

  const popup = document.createElement('div');
  popup.className = 'info-popup';
  popup.id = 'info-popup';
  popup.innerHTML = `
    <div class="info-popup-content">
      <div class="info-popup-logo">
        <svg viewBox="0 0 32 32" width="24" height="24" fill="none">
          <rect x="2" y="4" width="28" height="24" rx="4" fill="var(--accent)"/>
          <polygon points="13,10 23,16 13,22" fill="#fff"/>
        </svg>
        <span>Kotik's Messenger <small>v1.0</small></span>
      </div>
      <div class="info-popup-divider"></div>
      <div class="info-popup-author">dev. Kotik's</div>
      <div class="info-popup-desc">Video & Music streaming platform</div>
    </div>
  `;

  document.body.appendChild(badge);
  document.body.appendChild(popup);

  // Close popup on outside click
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.info-badge-circle') && !e.target.closest('.info-popup')) {
      popup.classList.remove('show');
    }
  });
}

function toggleInfoPopup() {
  const popup = $('info-popup');
  popup.classList.toggle('show');
}

// ═══ Dynamic CSS injection ═══
function injectDynamicStyles() {
  const style = document.createElement('style');
  style.textContent = `
    /* ─── Playing track highlight ─── */
    .music-track.playing {
      background: linear-gradient(90deg, rgba(255,255,255,0.15) 0%, transparent 100%) !important;
      border-left: 3px solid var(--accent) !important;
      padding-left: 13px;
    }
    .music-track.playing .music-track-title {
      color: var(--accent2) !important;
      font-weight: 600;
    }
    .music-track.playing .music-track-num {
      color: var(--accent) !important;
    }

    /* ─── Cover art play/pause overlay ─── */
    .cover-play-wrap {
      position: relative;
      cursor: pointer;
    }
    .cover-play-overlay {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(0,0,0,0.5);
      border-radius: 6px;
      opacity: 0;
      transition: opacity 0.2s;
      color: #fff;
    }
    .cover-play-overlay svg { width: 20px; height: 20px; }
    .cover-play-wrap:hover .cover-play-overlay { opacity: 1; }
    .cover-play-overlay.active { opacity: 1; }
    .music-track.playing .cover-play-overlay { background: rgba(255,255,255,0.6); }

    /* ─── Playing animation icon ─── */
    .playing-anim-icon .bar {
      animation: playingBars 0.8s ease-in-out infinite alternate;
      transform-origin: bottom;
    }
    .playing-anim-icon .bar1 { animation-delay: 0s; }
    .playing-anim-icon .bar2 { animation-delay: 0.2s; }
    .playing-anim-icon .bar3 { animation-delay: 0.4s; }
    @keyframes playingBars {
      0% { transform: scaleY(0.3); }
      100% { transform: scaleY(1); }
    }

    /* ─── Volume percentage badge ─── */
    .vol-pct-badge {
      position: absolute;
      top: -22px;
      right: 0;
      font-size: 11px;
      color: var(--text2);
      background: var(--bg2);
      padding: 1px 5px;
      border-radius: 4px;
      pointer-events: none;
      white-space: nowrap;
      opacity: 0.8;
      font-variant-numeric: tabular-nums;
    }

    /* ─── Player tap overlay — FIXED for PC ─── */
    .player-tap-overlay {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: 48px; /* Don't cover controls area */
      display: flex;
      z-index: 3;
    }
    .tap-zone {
      flex: 1;
      cursor: pointer;
    }
    .tap-zone-left { flex: 0 0 30%; }
    .tap-zone-center { flex: 0 0 40%; }
    .tap-zone-right { flex: 0 0 30%; }

    /* Controls must be ABOVE the overlay */
    .player-controls {
      z-index: 10 !important;
      pointer-events: auto !important;
    }

    /* ─── Tap feedback animation ─── */
    .tap-feedback {
      position: absolute;
      z-index: 10;
      pointer-events: none;
      opacity: 0;
      transform: scale(0.5);
    }
    .tap-feedback svg {
      width: 56px;
      height: 56px;
    }
    .tap-feedback {
      display: flex; flex-direction: column; align-items: center; gap: 2px;
    }
    .tap-feedback-label {
      font-size: 12px; font-weight: 600; color: #fff;
      text-shadow: 0 1px 4px rgba(0,0,0,.8);
    }
    .tap-feedback-center {
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%) scale(0.5);
    }
    .tap-feedback-left {
      top: 50%;
      left: 20%;
      transform: translate(-50%, -50%) scale(0.5);
    }
    .tap-feedback-right {
      top: 50%;
      right: 20%;
      left: auto;
      transform: translate(50%, -50%) scale(0.5);
    }
    .tap-feedback-animate {
      animation: tapFeedbackFade 0.6s ease forwards;
    }
    @keyframes tapFeedbackFade {
      0% { opacity: 0; transform: scale(0.5); }
      30% { opacity: 1; transform: scale(1.1); }
      60% { opacity: 1; transform: scale(1); }
      100% { opacity: 0; transform: scale(1.2); }
    }
    .tap-feedback-center.tap-feedback-animate {
      animation: tapFeedbackFadeCenter 0.6s ease forwards;
    }
    @keyframes tapFeedbackFadeCenter {
      0% { opacity: 0; transform: translate(-50%, -50%) scale(0.5); }
      30% { opacity: 1; transform: translate(-50%, -50%) scale(1.1); }
      60% { opacity: 1; transform: translate(-50%, -50%) scale(1); }
      100% { opacity: 0; transform: translate(-50%, -50%) scale(1.2); }
    }
    .tap-feedback-left.tap-feedback-animate {
      animation: tapFeedbackFadeLeft 0.6s ease forwards;
    }
    @keyframes tapFeedbackFadeLeft {
      0% { opacity: 0; transform: translate(-50%, -50%) scale(0.5); }
      30% { opacity: 1; transform: translate(-50%, -50%) scale(1.1); }
      60% { opacity: 1; transform: translate(-50%, -50%) scale(1); }
      100% { opacity: 0; transform: translate(-50%, -50%) scale(1.2); }
    }
    .tap-feedback-right.tap-feedback-animate {
      animation: tapFeedbackFadeRight 0.6s ease forwards;
    }
    @keyframes tapFeedbackFadeRight {
      0% { opacity: 0; transform: translate(50%, -50%) scale(0.5); }
      30% { opacity: 1; transform: translate(50%, -50%) scale(1.1); }
      60% { opacity: 1; transform: translate(50%, -50%) scale(1); }
      100% { opacity: 0; transform: translate(50%, -50%) scale(1.2); }
    }

    /* ─── Collapsible description ─── */
    .watch-description-wrap {
      margin-top: 12px;
      padding: 12px 16px;
      background: var(--bg2);
      border-radius: var(--radius-sm);
    }
    .watch-description-label {
      font-size: 13px;
      font-weight: 600;
      color: var(--text2);
      margin-bottom: 8px;
      text-transform: uppercase;
      letter-spacing: 0.3px;
    }
    .watch-description.collapsed {
      max-height: 60px;
      overflow: hidden;
      position: relative;
    }
    .watch-description.collapsed::after {
      content: '';
      position: absolute;
      bottom: 0; left: 0; right: 0;
      height: 30px;
      background: linear-gradient(transparent, var(--bg2));
    }
    .watch-description {
      font-size: 14px;
      color: var(--text2);
      line-height: 1.5;
      white-space: pre-wrap;
      transition: max-height 0.3s ease;
    }
    .desc-toggle-btn {
      margin-top: 8px;
      font-size: 13px;
      color: var(--accent2);
      cursor: pointer;
      background: none;
      border: none;
      padding: 0;
      font-weight: 500;
    }
    .desc-toggle-btn:hover { text-decoration: underline; }

    /* ─── Author content tabs ─── */
    .author-content-tab { padding-top: 16px; }

    /* ─── Auto-hide player controls ─── */
    .player-container .player-controls {
      transition: opacity 0.3s ease, visibility 0.3s ease;
    }
    .player-container:not(.controls-visible) .player-controls {
      opacity: 0;
      visibility: hidden;
    }
    .player-container.controls-visible .player-controls {
      opacity: 1;
      visibility: visible;
    }

    /* ─── Profile video status badges ─── */
    .my-video-status-badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 10px;
      font-size: 11px;
      font-weight: 500;
    }
    .my-video-status-badge.status-ready {
      background: rgba(34, 197, 94, 0.15);
      color: #22c55e;
    }
    .my-video-status-badge.status-processing {
      background: rgba(234, 179, 8, 0.15);
      color: #eab308;
      animation: pulseProcessing 1.5s ease-in-out infinite;
    }
    @keyframes pulseProcessing {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.5; }
    }
    .my-video-processing {
      opacity: 0.7;
      cursor: default;
    }
    /* ─── Processing video cards on main grid ─── */
    .video-card-processing {
      opacity: 0.65;
      cursor: default;
      pointer-events: none;
    }
    .video-card-thumb-placeholder {
      width: 100%; height: 100%;
      display: flex; align-items: center; justify-content: center;
      background: var(--bg3);
    }
    .video-card-status-badge {
      position: absolute; bottom: 6px; right: 6px;
      background: rgba(234,179,8,0.85); color: #000;
      padding: 2px 8px; border-radius: 4px;
      font-size: 11px; font-weight: 600;
      animation: pulseProcessing 1.5s ease-in-out infinite;
    }
    .my-video-thumb-placeholder {
      width: 100%;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--bg2);
    }
    .loader-small {
      width: 20px;
      height: 20px;
      border: 2px solid var(--text3);
      border-top-color: var(--accent);
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
    }

    /* ─── Info badge circle + popup ─── */
    .info-badge-circle {
      position: fixed;
      bottom: 16px;
      right: 16px;
      width: 36px;
      height: 36px;
      border-radius: 50%;
      background: var(--bg3);
      border: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      z-index: 90;
      transition: all 0.2s;
      color: var(--text3);
    }
    .info-badge-circle:hover {
      background: var(--bg4);
      color: var(--text);
      transform: scale(1.1);
    }
    .info-badge-circle svg {
      width: 18px;
      height: 18px;
    }
    .music-bar[style*="display: block"] ~ .info-badge-circle,
    .music-bar:not([style*="display: none"]):not([style*="display:none"]) ~ .info-badge-circle {
      bottom: 72px;
    }

    .info-popup {
      position: fixed;
      bottom: 60px;
      right: 16px;
      background: var(--bg2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
      min-width: 220px;
      z-index: 91;
      box-shadow: 0 8px 24px rgba(0,0,0,.5);
      opacity: 0;
      transform: translateY(10px) scale(0.95);
      pointer-events: none;
      transition: all 0.2s ease;
    }
    .info-popup.show {
      opacity: 1;
      transform: translateY(0) scale(1);
      pointer-events: auto;
    }
    .info-popup-logo {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 15px;
      font-weight: 600;
    }
    .info-popup-logo small {
      font-size: 11px;
      color: var(--text3);
      font-weight: 400;
    }
    .info-popup-divider {
      height: 1px;
      background: var(--border);
      margin: 10px 0;
    }
    .info-popup-author {
      font-size: 13px;
      color: var(--accent2);
      font-style: italic;
    }
    .info-popup-desc {
      font-size: 12px;
      color: var(--text3);
      margin-top: 4px;
    }

    /* ─── Mini player ─── */
    .mini-player {
      position: fixed;
      bottom: 16px;
      right: 16px;
      width: 320px;
      background: var(--bg2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      z-index: 200;
      box-shadow: 0 8px 32px rgba(0,0,0,.6);
      overflow: hidden;
      display: flex;
      flex-direction: column;
      animation: miniPlayerIn 0.3s ease;
    }
    @keyframes miniPlayerIn {
      from { opacity: 0; transform: translateY(20px) scale(0.9); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .mini-player-video-wrap {
      position: relative;
      width: 100%;
      aspect-ratio: 16/9;
      background: #000;
    }
    .mini-player-video-wrap video {
      width: 100%;
      height: 100%;
      object-fit: contain;
    }
    .mini-player-controls {
      position: absolute;
      bottom: 0;
      left: 0;
      right: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 6px;
      background: linear-gradient(transparent, rgba(0,0,0,.7));
      opacity: 0;
      transition: opacity 0.2s;
    }
    .mini-player-video-wrap:hover .mini-player-controls { opacity: 1; }
    .mini-ctrl-btn {
      width: 32px;
      height: 32px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 50%;
      color: #fff;
      cursor: pointer;
      background: none;
      border: none;
      transition: background 0.2s;
    }
    .mini-ctrl-btn:hover { background: rgba(255,255,255,.2); }
    .mini-player-info {
      padding: 8px 12px;
    }
    .mini-player-title {
      font-size: 13px;
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Adjust info badge when mini player is active */
    .mini-player ~ .info-badge-circle {
      display: none;
    }

    @media (max-width: 480px) {
      .mini-player {
        width: calc(100% - 20px);
        right: 10px;
        bottom: 10px;
      }
    }

    /* ─── Fullscreen music player ─── */
    .full-music-player {
      position: fixed;
      inset: 0;
      z-index: 300;
      display: flex;
      align-items: flex-end;
      justify-content: center;
    }
    .fmp-backdrop {
      position: absolute;
      inset: 0;
      background: rgba(0,0,0,.7);
      backdrop-filter: blur(20px);
    }
    .fmp-container {
      position: relative;
      width: 100%;
      max-width: 480px;
      max-height: 95vh;
      background: var(--bg);
      border-radius: 20px 20px 0 0;
      padding: 24px 24px 32px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      align-items: center;
      animation: fmpSlideUp 0.35s ease;
    }
    @keyframes fmpSlideUp {
      from { transform: translateY(100%); }
      to { transform: translateY(0); }
    }
    .fmp-close {
      position: absolute;
      top: 12px;
      left: 50%;
      transform: translateX(-50%);
      background: none;
      border: none;
      color: var(--text3);
      cursor: pointer;
      padding: 4px;
      transition: color 0.2s;
    }
    .fmp-close:hover { color: var(--text); }
    .fmp-cover {
      width: 240px;
      height: 240px;
      border-radius: 16px;
      overflow: hidden;
      background: var(--bg3);
      display: flex;
      align-items: center;
      justify-content: center;
      margin-top: 32px;
      box-shadow: 0 8px 32px rgba(0,0,0,.4);
    }
    .fmp-cover img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .fmp-info {
      text-align: center;
      margin-top: 20px;
      width: 100%;
    }
    .fmp-title {
      font-size: 20px;
      font-weight: 700;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .fmp-artist {
      font-size: 14px;
      color: var(--text2);
      margin-top: 4px;
    }
    .fmp-artist-link {
      cursor: pointer;
      color: var(--accent2);
      transition: color 0.15s;
    }
    .fmp-artist-link:hover { text-decoration: underline; }
    .fmp-progress-wrap {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      margin-top: 20px;
    }
    .fmp-time {
      font-size: 11px;
      color: var(--text3);
      min-width: 36px;
      text-align: center;
      font-variant-numeric: tabular-nums;
    }
    .fmp-progress {
      flex: 1;
      position: relative;
      height: 4px;
      background: var(--bg3);
      border-radius: 2px;
    }
    .fmp-progress-played {
      position: absolute;
      top: 0; left: 0; bottom: 0;
      background: var(--accent);
      border-radius: 2px;
      pointer-events: none;
    }
    .fmp-seek {
      position: absolute;
      top: -6px; left: 0;
      width: 100%;
      height: 16px;
      -webkit-appearance: none;
      appearance: none;
      background: transparent;
      cursor: pointer;
    }
    .fmp-seek::-webkit-slider-thumb {
      -webkit-appearance: none;
      width: 14px; height: 14px;
      border-radius: 50%;
      background: var(--accent);
      border: 2px solid var(--bg);
      box-shadow: 0 2px 6px rgba(0,0,0,.3);
    }
    .fmp-controls {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 16px;
      margin-top: 20px;
      width: 100%;
    }
    .fmp-btn {
      background: none;
      border: none;
      color: var(--text);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: color 0.15s, transform 0.15s;
      padding: 6px;
      border-radius: 50%;
    }
    .fmp-btn:hover { transform: scale(1.1); }
    .fmp-btn-sm { color: var(--text3); }
    .fmp-btn-sm.active { color: var(--accent2); }
    .fmp-btn-play {
      width: 60px; height: 60px;
      border-radius: 50%;
      background: var(--accent);
      color: #fff;
    }
    .fmp-btn-play:hover { background: #b8b8b8; transform: scale(1.05); }
    /* Extra actions row: volume popover + queue toggle */
    .fmp-extra-row {
      display: flex; align-items: center; justify-content: center;
      gap: 18px; margin-top: 14px;
    }
    .fmp-vol-anchor { position: relative; }
    .fmp-vol-popover {
      position: absolute; bottom: 42px; left: 50%; transform: translateX(-50%);
      display: none; align-items: center; gap: 8px;
      background: var(--bg3); border: 1px solid var(--border);
      border-radius: 20px; padding: 8px 14px;
      box-shadow: 0 8px 24px rgba(0,0,0,.6);
      z-index: 5; width: 200px;
    }
    .fmp-vol-popover.show { display: flex; }
    /* Queue slide-out panel (right side) */
    .fmp-queue-panel {
      position: absolute; top: 0; right: 0; bottom: 0;
      width: min(340px, 88vw);
      background: var(--bg2); border-left: 1px solid var(--border);
      z-index: 10;
      transform: translateX(100%);
      transition: transform .28s ease;
      display: flex; flex-direction: column;
      padding: 14px;
    }
    .fmp-queue-panel.open { transform: translateX(0); }
    .fmp-queue-panel-header {
      display: flex; align-items: center; justify-content: space-between;
      font-size: 13px; font-weight: 600; color: var(--text2);
      text-transform: uppercase; letter-spacing: .3px;
      margin-bottom: 10px; flex-shrink: 0;
    }
    .fmp-volume-slider {
      flex: 1;
      -webkit-appearance: none;
      appearance: none;
      height: 4px;
      background: var(--bg3);
      border-radius: 2px;
      outline: none;
      cursor: pointer;
    }
    .fmp-volume-slider::-webkit-slider-thumb {
      -webkit-appearance: none;
      width: 12px; height: 12px;
      border-radius: 50%;
      background: var(--accent);
    }
    .fmp-queue {
      width: 100%;
      flex: 1;
      overflow-y: auto;
    }
    .fmp-queue-item {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 6px 8px;
      border-radius: 8px;
      cursor: pointer;
      transition: background 0.15s;
    }
    .fmp-queue-item:hover { background: var(--bg3); }
    .fmp-queue-item.active {
      background: rgba(255,255,255,0.15);
      border-left: 3px solid var(--accent);
    }
    .fmp-queue-num {
      font-size: 12px;
      color: var(--text3);
      width: 20px;
      text-align: center;
    }
    .fmp-queue-cover {
      width: 36px; height: 36px;
      border-radius: 6px;
      overflow: hidden;
      background: var(--bg3);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .fmp-queue-cover img { width: 100%; height: 100%; object-fit: cover; }
    .fmp-queue-cover svg { width: 16px; height: 16px; }
    .fmp-queue-info { flex: 1; min-width: 0; }
    .fmp-queue-title {
      font-size: 13px;
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .fmp-queue-artist {
      font-size: 11px;
      color: var(--text3);
    }
    .fmp-queue-dur {
      font-size: 11px;
      color: var(--text3);
      font-variant-numeric: tabular-nums;
    }
    @media (max-width: 480px) {
      .fmp-cover { width: 200px; height: 200px; }
      .fmp-container { padding: 16px 16px 24px; }
    }

    /* ─── Music sub-tabs ─── */
    .music-sub-tabs {
      display: flex;
      gap: 4px;
      margin-bottom: 16px;
      background: var(--bg2);
      border-radius: 12px;
      padding: 4px;
      width: fit-content;
    }
    .music-sub-tab {
      padding: 8px 20px;
      border-radius: 10px;
      background: none;
      border: none;
      color: var(--text2);
      cursor: pointer;
      font-size: 13px;
      font-weight: 500;
      transition: all 0.2s;
    }
    .music-sub-tab.active {
      background: var(--accent);
      color: #fff;
    }
    .music-sub-tab:hover:not(.active) {
      background: var(--bg3);
    }

    /* ─── Artist link ─── */
    .artist-link {
      cursor: pointer;
      color: var(--text2);
      transition: color 0.15s;
    }
    .artist-link:hover {
      color: var(--accent2);
      text-decoration: underline;
    }

    /* ─── Messenger styles ─── */
    .chat-layout { display: flex; height: calc(100vh - 112px); margin: -20px; margin-top: 0; }
    .chat-sidebar { width: 320px; border-right: 1px solid var(--border); display: flex; flex-direction: column; background: var(--bg2); flex-shrink: 0; }
    .chat-sidebar-header { padding: 12px 16px; border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 8px; }
    .chat-sidebar-header h3 { flex: 1; font-size: 16px; font-weight: 600; }
    .chat-search { padding: 8px 12px; border-bottom: 1px solid var(--border); }
    .chat-search input { width: 100%; padding: 8px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 20px; color: var(--text); font-size: 13px; outline: none; }
    .chat-search input:focus { border-color: var(--accent); }
    .chat-list { flex: 1; overflow-y: auto; }
    .chat-item { display: flex; align-items: center; gap: 12px; padding: 12px 16px; cursor: pointer; transition: background 0.15s; border-bottom: 1px solid rgba(255,255,255,0.03); }
    .chat-item:hover { background: var(--bg3); }
    .chat-item.active { background: var(--accent-bg); border-left: 3px solid var(--accent); padding-left: 13px; }
    .chat-item-avatar { width: 44px; height: 44px; border-radius: 50%; background: var(--accent-bg); display: flex; align-items: center; justify-content: center; font-weight: 600; font-size: 16px; color: var(--accent2); overflow: hidden; flex-shrink: 0; position: relative; }
    .chat-item-avatar img { width: 100%; height: 100%; object-fit: cover; }
    .online-dot { position: absolute; bottom: 1px; right: 1px; width: 10px; height: 10px; background: #4caf50; border-radius: 50%; border: 2px solid var(--bg2); z-index: 2; }
    .chat-main-header .online-dot { width: 8px; height: 8px; bottom: 0; right: 0; }
    .chat-item-avatar:has(.online-dot) { overflow: visible; }
    .chat-item-info { flex: 1; min-width: 0; }
    .chat-item-name { font-size: 14px; font-weight: 500; display: flex; align-items: center; gap: 6px; }
    .chat-item-name .unread-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); flex-shrink: 0; }
    .chat-item-last { font-size: 12px; color: var(--text3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
    .chat-item-time { font-size: 11px; color: var(--text3); flex-shrink: 0; align-self: flex-start; margin-top: 2px; }

    .chat-main { flex: 1; display: flex; flex-direction: column; min-width: 0; position: relative; }
    .chat-main-header { padding: 12px 16px; border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 12px; background: var(--bg2); }
    .chat-main-header .chat-item-avatar { width: 36px; height: 36px; font-size: 14px; }
    .chat-main-header-info { flex: 1; min-width: 0; }
    .chat-main-header-name { font-size: 15px; font-weight: 600; }
    .chat-main-header-status { font-size: 12px; color: var(--text3); }
    .chat-messages { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 4px; }
    .chat-msg { max-width: 70%; padding: 8px 14px; border-radius: 16px; font-size: 14px; line-height: 1.4; word-break: break-word; position: relative; animation: msgSlideIn 0.25s ease; }
    .msg-upload-overlay { position: absolute; inset: 0; background: rgba(0,0,0,.52); border-radius: inherit; display: flex; align-items: center; justify-content: center; z-index: 5; pointer-events: all; cursor: default; }
    .msg-progress-ring { display: block; filter: drop-shadow(0 1px 3px rgba(0,0,0,.4)); }
    .chat-msg.sent { align-self: flex-end; background: var(--accent); color: #fff; border-bottom-right-radius: 4px; }
    .chat-msg.received { align-self: flex-start; background: var(--bg3); color: var(--text); border-bottom-left-radius: 4px; }
    @keyframes msgSlideIn { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: translateY(0); } }
    .chat-msg-time { font-size: 10px; opacity: 0.6; margin-top: 2px; display: flex; align-items: center; gap: 3px; }
    .chat-msg.sent .chat-msg-time { justify-content: flex-end; }
    .msg-check { font-size: 11px; font-weight: 700; color: rgba(255,255,255,.5); letter-spacing: -2px; }
    .msg-check.read { color: #69c0ff; }
    .chat-msg-sender { font-size: 11px; color: var(--accent2); font-weight: 600; margin-bottom: 2px; }
    .chat-date-separator { text-align: center; padding: 8px 0; font-size: 12px; color: var(--text3); }
    /* Floating date pill — shown while scrolling through history.
       Positioned absolutely against .chat-main (not sticky inside
       .chat-messages), so it overlays the scrolling content without
       reserving any layout space itself — its top offset is set from JS to
       sit just below the conversation header, whatever height that is. */
    .chat-date-float {
      position: absolute; left: 50%; transform: translateX(-50%) translateY(-6px);
      z-index: 6;
      background: var(--bg3); color: var(--text2);
      font-size: 12px; font-weight: 500; padding: 5px 14px; border-radius: 12px;
      box-shadow: 0 2px 10px rgba(0,0,0,.4);
      opacity: 0; pointer-events: none;
      transition: opacity .2s ease, transform .2s ease;
      white-space: nowrap;
    }
    .chat-date-float.show { opacity: 1; transform: translateX(-50%) translateY(0); }
    .chat-typing { padding: 4px 16px; font-size: 12px; color: var(--text3); font-style: italic; min-height: 20px; }

    .chat-input-area { padding: 12px 16px; border-top: 1px solid var(--border); display: flex; gap: 8px; align-items: flex-end; background: var(--bg2); }
    .chat-input-area textarea { flex: 1; padding: 10px 14px; background: var(--bg); border: 1px solid var(--border); border-radius: 20px; color: var(--text); font-size: 14px; outline: none; resize: none; max-height: 120px; min-height: 40px; line-height: 1.4; overflow-y: hidden; }
    .chat-input-area textarea:focus { border-color: var(--accent); }
    .chat-send-btn { width: 40px; height: 40px; border-radius: 50%; background: var(--accent); color: #fff; display: flex; align-items: center; justify-content: center; flex-shrink: 0; transition: background 0.15s; }
    .chat-send-btn:hover { background: #b8b8b8; }
    .chat-send-btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .chat-send-btn svg { width: 18px; height: 18px; }

    .chat-empty { flex: 1; display: flex; align-items: center; justify-content: center; flex-direction: column; color: var(--text3); gap: 12px; }
    .chat-empty svg { width: 48px; height: 48px; opacity: 0.3; }
    .chat-empty-icon { width: 64px; height: auto; opacity: 0.35; }

    /* ─── Chats tab icon (raster image, /chat-icon.png) ─── */
    .tab-cat-icon { width: 18px; height: auto; display: block; opacity: 0.65; transition: opacity var(--transition); }
    .tab:hover .tab-cat-icon { opacity: 0.85; }
    .tab.active .tab-cat-icon { opacity: 1; }

    .new-chat-modal { position: fixed; inset: 0; z-index: 200; background: rgba(0,0,0,0); display: none; align-items: center; justify-content: center; backdrop-filter: blur(0px); transition: background 0.25s, backdrop-filter 0.25s; }
    .new-chat-modal.show { display: flex; background: rgba(0,0,0,.6); backdrop-filter: blur(4px); }
    .new-chat-modal-content { transform: scale(0.95); opacity: 0; transition: transform 0.2s ease, opacity 0.2s ease; }
    .new-chat-modal.show .new-chat-modal-content { transform: scale(1); opacity: 1; }
    .new-chat-modal-content { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); padding: 24px; width: 90%; max-width: 440px; max-height: 80vh; overflow-y: auto; }
    .user-search-results { max-height: 200px; overflow-y: auto; margin-top: 8px; }
    .user-search-item { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; cursor: pointer; transition: background 0.15s; }
    .user-search-item:hover { background: var(--bg3); }
    .user-search-item .chat-item-avatar { width: 32px; height: 32px; font-size: 13px; }
    .selected-members { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0; }
    .selected-member-chip { display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; background: var(--accent-bg); border-radius: 12px; font-size: 12px; color: var(--accent2); }
    .selected-member-chip button { background: none; border: none; color: var(--text3); cursor: pointer; font-size: 14px; padding: 0 2px; }

    .chat-unread-badge { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--accent); color: #fff; font-size: 11px; font-weight: 600; }
    .tab .chat-unread-badge { margin-left: 6px; }

    .chat-group-info { padding: 16px; border-bottom: 1px solid var(--border); }
    .chat-member-list { max-height: 200px; overflow-y: auto; }
    .chat-member-item { display: flex; align-items: center; gap: 10px; padding: 6px 10px; font-size: 13px; }
    .chat-member-item .chat-item-avatar { width: 28px; height: 28px; font-size: 11px; }
    .chat-member-role { font-size: 10px; color: var(--accent2); background: var(--accent-bg); padding: 1px 6px; border-radius: 8px; margin-left: auto; }

    /* ─── Chat attachments ─── */
    .chat-attach-menu {
      position: absolute;
      bottom: 60px;
      left: 16px;
      background: var(--bg2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 4px;
      z-index: 20;
      box-shadow: 0 4px 16px rgba(0,0,0,.4);
      min-width: 180px;
    }
    .chat-attach-option {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 12px;
      border-radius: 8px;
      cursor: pointer;
      font-size: 13px;
      color: var(--text);
      transition: background 0.15s;
    }
    .chat-attach-option:hover { background: var(--bg3); }
    .chat-attach-option svg { width: 18px; height: 18px; flex-shrink: 0; }
    .chat-attach-preview {
      display: flex;
      gap: 8px;
      padding: 8px 16px;
      border-top: 1px solid var(--border);
      overflow-x: auto;
      background: var(--bg2);
    }
    .chat-attach-chip {
      position: relative;
      border-radius: 8px;
      overflow: hidden;
      border: 1px solid var(--border);
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 8px;
      background: var(--bg3);
      font-size: 12px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .chat-attach-chip img { width: 40px; height: 40px; object-fit: cover; border-radius: 4px; }
    .chat-attach-chip button { background: none; border: none; color: var(--text3); cursor: pointer; font-size: 16px; padding: 0 2px; }
    .chat-attach-img { max-width: 240px; max-height: 180px; border-radius: 8px; cursor: pointer; margin-bottom: 4px; display: block; }
    .chat-attach-video-wrap { max-width: 300px; border-radius: 10px; overflow: hidden; margin-bottom: 4px; background: #000; }
    .chat-attach-video-wrap video { width: 100%; display: block; }
    .chat-attach-audio-wrap { max-width: 280px; margin-bottom: 4px; background: rgba(255,255,255,.05); border-radius: 10px; padding: 8px 12px; }
    .chat-audio-name { font-size: 11px; color: var(--text2); margin-bottom: 4px; }
    .chat-attach-audio-wrap audio { width: 100%; height: 32px; }
    .chat-attach-file {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      background: rgba(255,255,255,0.08);
      border-radius: 10px;
      font-size: 13px;
      color: var(--text);
      text-decoration: none;
      margin-bottom: 4px;
      transition: background 0.15s;
    }
    .chat-attach-file:hover { background: rgba(255,255,255,0.15); }
    .chat-attach-file svg { color: var(--accent2); flex-shrink: 0; }
    .chat-attach-file .file-size { font-size: 11px; color: var(--text3); margin-left: 4px; }
    .chat-msg-text { white-space: pre-wrap; }

    /* Message context menu — iOS action sheet style */
    .msg-ctx-backdrop {
      position: fixed; inset: 0; z-index: 600;
      background: rgba(0,0,0,.45);
      animation: ctxFadeIn .15s ease;
    }
    @keyframes ctxFadeIn { from { opacity: 0 } to { opacity: 1 } }
    .msg-context-menu {
      position: fixed; z-index: 601;
      left: 50%; bottom: 24px;
      transform: translateX(-50%) translateY(20px);
      width: min(340px, calc(100vw - 32px));
      background: var(--bg2);
      border-radius: 16px;
      overflow: hidden;
      box-shadow: 0 12px 48px rgba(0,0,0,.6);
      opacity: 0;
      transition: opacity .15s ease, transform .15s ease;
    }
    .msg-context-menu.show {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
    .msg-ctx-option {
      display: flex; align-items: center; gap: 14px;
      padding: 15px 20px;
      cursor: pointer; font-size: 15px; color: var(--text);
      border-bottom: 1px solid var(--border);
      transition: background .1s;
      -webkit-tap-highlight-color: transparent;
      user-select: none;
    }
    .msg-ctx-option:last-child { border-bottom: none; }
    .msg-ctx-option:active { background: var(--bg3); }
    .msg-ctx-option svg { flex-shrink: 0; opacity: .7; }
    .msg-ctx-option.danger { color: #ef5350; }
    .msg-ctx-option.danger svg { opacity: 1; }

    /* Header chat menu stays small positioned */
    #chat-header-menu {
      width: auto; min-width: 160px; bottom: auto; left: auto;
      right: 12px; top: 52px;
      transform: none; font-size: 13px;
    }
    #chat-header-menu.show { transform: none; opacity: 1; }
    #chat-header-menu .msg-ctx-option { padding: 10px 16px; font-size: 13px; }

    /* Reply */
    .chat-reply-preview { padding: 0 16px; background: var(--bg2); }
    .reply-bar {
      display: flex; align-items: center; gap: 8px; padding: 8px 12px;
      background: rgba(255,255,255,.1); border-left: 3px solid var(--accent);
      border-radius: 0 8px 8px 0;
    }
    .reply-info { flex: 1; min-width: 0; }
    .reply-name { display: block; font-size: 11px; font-weight: 600; color: var(--accent2); }
    .reply-text { display: block; font-size: 12px; color: var(--text2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .reply-bar button { background: none; border: none; color: var(--text3); font-size: 18px; cursor: pointer; padding: 0 4px; }
    .msg-reply-quote {
      padding: 4px 8px; margin-bottom: 4px; border-left: 2px solid var(--accent); cursor: pointer;
      background: rgba(255,255,255,.05); border-radius: 0 6px 6px 0; font-size: 12px;
    }
    .msg-reply-quote .reply-name { font-size: 10px; }
    .msg-reply-quote .reply-text { font-size: 11px; }
    .chat-msg.sent .msg-reply-quote { border-left-color: rgba(255,255,255,.4); background: rgba(255,255,255,.1); }

    /* Message highlight on scroll-to */
    .msg-highlight { animation: msgFlash 1.5s ease; }
    @keyframes msgFlash { 0%,100% { background: inherit; } 30% { background: rgba(255,255,255,.3); } }

    /* Media download buttons */
    .media-dl-btn {
      position: absolute; bottom: 6px; right: 6px; width: 28px; height: 28px; border-radius: 50%;
      background: rgba(0,0,0,.6); color: #fff; display: flex; align-items: center; justify-content: center;
      text-decoration: none; font-size: 14px; backdrop-filter: blur(4px); transition: background 0.15s;
    }
    .media-dl-btn:hover { background: rgba(0,0,0,.85); }
    .media-dl-btn-inline {
      width: 32px; height: 32px; border-radius: 50%; background: var(--accent-bg); color: var(--accent2);
      display: flex; align-items: center; justify-content: center; text-decoration: none; font-size: 14px;
      flex-shrink: 0; transition: background 0.15s;
    }
    .media-dl-btn-inline:hover { background: var(--accent); color: #fff; }

    .media-picker-list { max-height: 300px; overflow-y: auto; }

    @media (max-width: 768px) {
      /* List mode (default): a normal tab section like Video/Music — flows
         inside <main>, respects the header/bottom-nav/music-bar spacing, and
         crucially leaves the bottom nav bar visible and tappable. Only an
         open conversation (class conversation-open, added by openChat()) goes
         fully immersive and covers the nav — see below. */
      .chat-layout {
        position: static;
        display: flex;
        height: calc(100dvh - 92px - var(--bottom-nav-h));
        margin: 0 -12px;
        width: calc(100% + 24px);
        background: var(--bg);
        border: none;
        border-radius: 0;
        overflow: hidden;
      }
      .chat-sidebar { width: 100%; background: var(--bg); }
      .chat-sidebar.hidden-mobile { display: none; }
      .chat-sidebar-header { padding-top: max(12px, env(safe-area-inset-top)); }
      .chat-main { width: 100%; display: flex; flex-direction: column; background: var(--bg); }
      .chat-main.hidden-mobile { display: none; }
      .chat-layout.conversation-open {
        position: fixed; inset: 0;
        height: 100%; height: 100dvh;
        width: 100%; margin: 0;
        z-index: 110;
        border: none; border-radius: 0;
      }
      .chat-messages { flex: 1; overflow-y: auto; padding: 10px; padding-bottom: 4px; }
      .chat-input-area {
        padding: 8px 10px;
        padding-bottom: max(8px, env(safe-area-inset-bottom));
        flex-shrink: 0;
      }
      .chat-input-area textarea { min-height: 36px; font-size: 16px; }
      .chat-msg { max-width: 85%; }
      /* NOTE: this used to be two separate rules — a later one clobbered the
         safe-area-aware padding-top from the first with a plain "padding"
         shorthand, which is exactly why the avatar/name/back button ended up
         hidden under the status bar. Keep this as ONE rule. */
      .chat-main-header { flex-shrink: 0; padding: 10px 12px; padding-top: max(10px, env(safe-area-inset-top)); }
      .chat-typing { padding: 2px 10px; min-height: 16px; font-size: 11px; flex-shrink: 0; }
      .chat-date-separator { padding: 6px 0; font-size: 11px; }
      .chat-attach-menu { bottom: 50px; }
      .chat-attach-preview { max-height: 60px; }
    }

    /* ─── Admin panel ─── */
    .admin-wrap { padding: 16px; max-width: 1100px; margin: 0 auto; }
    .admin-top { margin-bottom: 24px; }
    .admin-title {
      display: flex; align-items: center; gap: 10px;
      font-size: 22px; font-weight: 700; color: var(--text1);
      margin-bottom: 16px;
    }
    .admin-stats-row { display: flex; gap: 12px; flex-wrap: wrap; }
    .admin-stat-card {
      background: var(--bg2); border: 1px solid var(--border);
      border-radius: 12px; padding: 14px 20px; min-width: 110px; text-align: center;
    }
    .admin-stat-val { font-size: 28px; font-weight: 700; color: var(--accent); line-height: 1; }
    .admin-stat-lbl { font-size: 12px; color: var(--text3); margin-top: 4px; }
    .admin-table-wrap {
      background: var(--bg2); border: 1px solid var(--border);
      border-radius: 14px; overflow: auto;
    }
    .admin-table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .admin-table th {
      text-align: left; padding: 12px 16px;
      font-size: 11px; font-weight: 600; text-transform: uppercase;
      color: var(--text3); border-bottom: 1px solid var(--border);
      background: var(--bg3); white-space: nowrap;
    }
    .admin-table td { padding: 12px 16px; border-bottom: 1px solid var(--border); vertical-align: middle; }
    .admin-table tr:last-child td { border-bottom: none; }
    .admin-table tr:hover td { background: rgba(255,255,255,0.04); }
    .admin-row-blocked td { opacity: 0.6; }
    .admin-user-cell { display: flex; align-items: center; gap: 10px; }
    .admin-avatar-wrap { position: relative; flex-shrink: 0; }
    .admin-avatar {
      width: 36px; height: 36px; border-radius: 50%; overflow: hidden;
      background: var(--accent); color: #fff; display: flex;
      align-items: center; justify-content: center; font-size: 14px; font-weight: 700;
    }
    .admin-avatar img { width: 100%; height: 100%; object-fit: cover; }
    .admin-user-info { min-width: 0; }
    .admin-user-name { font-weight: 600; color: var(--text1); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 150px; }
    .admin-user-login { font-size: 11px; color: var(--text3); }
    .admin-me-badge { background: var(--accent); color: #fff; border-radius: 4px; padding: 1px 5px; font-size: 10px; vertical-align: middle; }
    .admin-email-cell { color: var(--text2); font-size: 12px; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .admin-date-cell { color: var(--text3); font-size: 12px; white-space: nowrap; }
    .admin-role-select {
      background: var(--bg3); border: 1px solid var(--border); color: var(--text1);
      border-radius: 6px; padding: 4px 8px; font-size: 12px; cursor: pointer;
    }
    .admin-role-select:disabled { opacity: 0.5; cursor: not-allowed; }
    .admin-status-badge {
      display: inline-block; padding: 3px 8px; border-radius: 20px;
      font-size: 11px; font-weight: 600; white-space: nowrap;
    }
    .admin-status-ok { background: rgba(76,175,80,0.15); color: #4caf50; }
    .admin-status-blocked { background: rgba(244,67,54,0.15); color: #f44336; }
    .admin-actions-cell { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .admin-action-btn {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 4px 8px; border-radius: 6px; border: 1px solid var(--border);
      font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap;
      transition: all 0.15s;
    }
    .admin-btn-pwd { background: var(--bg3); color: var(--text2); }
    .admin-btn-pwd:hover { border-color: var(--accent); color: var(--accent); }
    .admin-btn-block { background: rgba(244,67,54,0.08); color: #f44336; border-color: rgba(244,67,54,0.3); }
    .admin-btn-block:hover { background: rgba(244,67,54,0.16); }
    .admin-btn-unblock { background: rgba(76,175,80,0.08); color: #4caf50; border-color: rgba(76,175,80,0.3); }
    .admin-btn-unblock:hover { background: rgba(76,175,80,0.16); }
    .admin-btn-del { background: rgba(244,67,54,0.06); color: #f44336; border-color: rgba(244,67,54,0.2); padding: 4px 7px; }
    .admin-btn-del:hover { background: rgba(244,67,54,0.16); }

    /* ─── Admin: mobile-app server pool ─── */
    .admin-servers-block { margin-top: 28px; }
    .admin-subtitle { display: flex; align-items: center; gap: 8px; font-size: 16px; font-weight: 700; color: var(--text1); margin-bottom: 6px; }
    .admin-servers-hint { font-size: 12.5px; color: var(--text3); line-height: 1.5; margin: 0 0 14px; max-width: 620px; }
    .admin-server-row {
      display: flex; align-items: center; gap: 10px;
      background: var(--bg2); border: 1px solid var(--border); border-radius: 10px;
      padding: 10px 14px; margin-bottom: 8px;
    }
    .admin-server-info { flex: 1; min-width: 0; }
    .admin-server-name { font-size: 13.5px; font-weight: 600; color: var(--text1); }
    .admin-server-url { font-size: 12px; color: var(--text3); font-family: monospace; margin-top: 1px; }
    .admin-server-add-row { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
    .admin-server-add-row input { flex: 1; min-width: 160px; }
    .admin-server-add-row button { flex-shrink: 0; }
    .admin-danger-block { border-top: 1px solid var(--border); padding-top: 22px; }
    .admin-danger-btn {
      background: rgba(255,69,58,.1); border: 1px solid rgba(255,69,58,.4); color: #ff6b60;
      padding: 10px 16px; border-radius: var(--radius-sm); font-size: 13.5px; font-weight: 600;
      transition: background var(--transition);
    }
    .admin-danger-btn:hover { background: rgba(255,69,58,.18); }

    @media (max-width: 768px) {
      .admin-wrap { padding: 10px; }
      .admin-table th:nth-child(3), .admin-table td:nth-child(3),
      .admin-table th:nth-child(4), .admin-table td:nth-child(4) { display: none; }
      .admin-user-name { max-width: 90px; }
      .admin-email-cell { max-width: 100px; }
    }

    /* ─── Chat inline image ─── */
    .chat-img-wrap {
      position: relative;
      display: inline-block;
      max-width: 260px;
      border-radius: 10px;
      overflow: hidden;
      cursor: zoom-in;
      margin-bottom: 4px;
    }
    .chat-img-wrap img {
      display: block;
      width: 100%;
      max-height: 220px;
      object-fit: cover;
      border-radius: 10px;
    }
    .chat-img-overlay {
      position: absolute;
      inset: 0;
      background: rgba(0,0,0,.35);
      display: flex;
      align-items: center;
      justify-content: center;
      opacity: 0;
      transition: opacity 0.2s;
      color: #fff;
      border-radius: 10px;
    }
    .chat-img-wrap:hover .chat-img-overlay { opacity: 1; }

    /* ─── Chat inline video player ─── */
    .chat-video-wrap {
      position: relative;
      max-width: 300px;
      border-radius: 10px;
      overflow: hidden;
      background: #000;
      margin-bottom: 4px;
    }
    .cvp-video {
      display: block;
      width: 100%;
      max-height: 220px;
      object-fit: contain;
    }
    /* Overlay — transparent tap target, shows controls when .cvp-controls-on or .cvp-paused on wrap */
    .cvp-overlay {
      position: absolute;
      inset: 0;
      cursor: pointer;
      background: transparent;
    }
    /* Dim background only when controls are visible */
    .chat-video-wrap.cvp-paused .cvp-overlay,
    .chat-video-wrap.cvp-show .cvp-overlay {
      background: rgba(0,0,0,.2);
    }
    /* Center play/pause button — YouTube style */
    .cvp-center-btn {
      position: absolute;
      top: 50%; left: 50%;
      transform: translate(-50%, -50%);
      width: 56px; height: 56px;
      border-radius: 50%;
      background: rgba(0,0,0,.58);
      display: flex; align-items: center; justify-content: center;
      border: none; cursor: pointer; padding: 0;
      opacity: 0;
      transition: opacity 0.2s;
      pointer-events: none;
    }
    .chat-video-wrap.cvp-paused .cvp-center-btn,
    .chat-video-wrap.cvp-show .cvp-center-btn {
      opacity: 1;
      pointer-events: auto;
    }
    /* Bottom controls bar */
    .cvp-controls {
      position: absolute;
      bottom: 0; left: 0; right: 0;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 8px;
      background: linear-gradient(transparent, rgba(0,0,0,.7));
      opacity: 0;
      transition: opacity 0.2s;
      pointer-events: none;
    }
    .chat-video-wrap.cvp-paused .cvp-controls,
    .chat-video-wrap.cvp-show .cvp-controls {
      opacity: 1;
      pointer-events: auto;
    }
    .cvp-progress-wrap {
      flex: 1;
      height: 18px;
      display: flex;
      align-items: center;
      cursor: pointer;
      position: relative;
    }
    .cvp-track {
      position: absolute;
      left: 0; right: 0;
      height: 3px;
      background: rgba(255,255,255,.3);
      border-radius: 2px;
    }
    .cvp-progress-played {
      position: absolute;
      height: 3px;
      width: 0%;
      background: #fff;
      border-radius: 2px;
      pointer-events: none;
    }
    .cvp-time {
      font-size: 10px;
      color: #fff;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .cvp-dl {
      color: rgba(255,255,255,.8);
      display: flex;
      align-items: center;
      text-decoration: none;
      flex-shrink: 0;
    }
    .cvp-dl:hover { color: #fff; }
    .cvp-fs {
      color: rgba(255,255,255,.8);
      display: flex;
      align-items: center;
      background: none; border: none; cursor: pointer; padding: 0;
      flex-shrink: 0;
    }
    .cvp-fs:hover { color: #fff; }

    /* ─── Chat inline audio player ─── */
    .chat-audio-player {
      display: flex;
      align-items: center;
      gap: 8px;
      max-width: 280px;
      background: rgba(255,255,255,.07);
      border-radius: 20px;
      padding: 8px 10px;
      margin-bottom: 4px;
    }
    .chat-msg.sent .chat-audio-player { background: rgba(255,255,255,.15); }
    .cap-btn {
      width: 34px; height: 34px;
      border-radius: 50%;
      background: var(--accent);
      color: #fff;
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      transition: background 0.15s;
    }
    .cap-btn:hover { background: #b8b8b8; }
    .chat-msg.sent .cap-btn { background: rgba(255,255,255,.3); }
    .chat-msg.sent .cap-btn:hover { background: rgba(255,255,255,.45); }
    .cap-body { flex: 1; min-width: 0; }
    .cap-name {
      font-size: 11px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      margin-bottom: 4px;
      opacity: 0.85;
    }
    .cap-progress-bar {
      height: 3px;
      background: rgba(255,255,255,.25);
      border-radius: 2px;
      cursor: pointer;
      position: relative;
      margin-bottom: 4px;
    }
    .cap-progress-fill {
      position: absolute;
      top: 0; left: 0; bottom: 0;
      width: 0%;
      background: var(--accent2);
      border-radius: 2px;
      pointer-events: none;
    }
    .chat-msg.sent .cap-progress-fill { background: rgba(255,255,255,.8); }
    .cap-time-row {
      display: flex;
      justify-content: space-between;
      font-size: 10px;
      opacity: 0.65;
      font-variant-numeric: tabular-nums;
    }
    .cap-dl {
      color: rgba(255,255,255,.6);
      display: flex;
      align-items: center;
      text-decoration: none;
      flex-shrink: 0;
      transition: color 0.15s;
    }
    .cap-dl:hover { color: rgba(255,255,255,.9); }

    /* ─── Chat file download card ─── */
    .chat-file-wrap {
      display: flex;
      align-items: center;
      gap: 10px;
      max-width: 260px;
      background: rgba(255,255,255,.07);
      border-radius: 12px;
      padding: 10px 12px;
      margin-bottom: 4px;
    }
    .chat-msg.sent .chat-file-wrap { background: rgba(255,255,255,.15); }
    .chat-file-icon { color: var(--accent2); flex-shrink: 0; }
    .chat-msg.sent .chat-file-icon { color: rgba(255,255,255,.8); }
    .chat-file-info { flex: 1; min-width: 0; }
    .chat-file-name {
      font-size: 13px;
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .chat-file-size { font-size: 11px; opacity: 0.6; margin-top: 2px; }
    .chat-file-dl {
      color: inherit;
      opacity: 0.6;
      display: flex;
      align-items: center;
      text-decoration: none;
      flex-shrink: 0;
      transition: opacity 0.15s;
    }
    .chat-file-dl:hover { opacity: 1; }

    /* ─── Quick reply button on message ─── */
    .msg-quick-reply {
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      width: 28px; height: 28px;
      border-radius: 50%;
      background: var(--bg2);
      border: 1px solid var(--border);
      color: var(--text2);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      opacity: 0;
      transition: opacity 0.15s, background 0.15s;
      z-index: 5;
      box-shadow: 0 2px 6px rgba(0,0,0,.2);
    }
    .chat-msg.sent .msg-quick-reply { left: -36px; right: auto; }
    .chat-msg.received .msg-quick-reply { right: -36px; left: auto; }
    .chat-msg:hover .msg-quick-reply,
    .chat-msg.touch-show .msg-quick-reply { opacity: 1; }
    .msg-quick-reply:hover { background: var(--accent-bg); color: var(--accent2); }

    /* ─── Inline message edit ─── */
    .msg-edit-wrap { display: flex; flex-direction: column; gap: 6px; width: 100%; }
    .msg-edit-input {
      width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--accent);
      border-radius: 10px; padding: 8px 10px; font-size: 14px; resize: none; outline: none;
      font-family: inherit; line-height: 1.4; box-sizing: border-box;
    }
    .msg-edit-actions { display: flex; gap: 8px; justify-content: flex-end; }
    .msg-edit-cancel, .msg-edit-save {
      padding: 4px 12px; border-radius: 8px; font-size: 13px; cursor: pointer; border: none;
    }
    .msg-edit-cancel { background: var(--bg3); color: var(--text2); }
    .msg-edit-save { background: var(--accent); color: #fff; }
    .msg-edited-badge { font-size: 11px; opacity: .55; font-style: italic; }

    /* ─── Chat wallpaper: frosted glass messages ─── */
    #chat-messages.has-wallpaper { background-attachment: local; }
    #chat-messages.has-wallpaper .chat-msg.sent {
      background: rgba(255,255,255,0.55) !important;
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
    }
    #chat-messages.has-wallpaper .chat-msg.received {
      background: rgba(20,20,20,0.55) !important;
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      color: #fff !important;
    }
    #chat-messages.has-wallpaper .chat-date-separator {
      background: rgba(0,0,0,0.45);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      border-radius: 12px;
      padding: 3px 12px;
      display: inline-block;
      margin: 0 auto;
      width: auto;
      align-self: center;
    }
    #chat-messages.has-wallpaper .chat-typing {
      color: rgba(255,255,255,0.75);
      text-shadow: 0 1px 3px rgba(0,0,0,.6);
    }
    #chat-messages.has-wallpaper .chat-msg.received .chat-msg-sender {
      color: #c8c0ff;
    }
    #chat-messages.has-wallpaper .chat-msg.received .chat-msg-time {
      color: rgba(255,255,255,0.55);
    }

    /* ─── AMOLED fine-tuning (always on — AMOLED is the only theme) ─── */
    .chat-msg.sent {
      background: #1a1530 !important;
      color: #fff !important;
      border: 1px solid #2e2650;
    }
    .chat-msg.received {
      background: #1a1a1a !important;
      color: #fff !important;
    }
    .chat-send-btn,
    .btn-primary,
    .profile-nav-btn.active {
      background: #e0e0e0 !important;
      color: #000 !important;
    }
    .chat-input-area textarea:focus {
      border-color: #888 !important;
    }
    .music-track.playing {
      background: linear-gradient(90deg, rgba(255,255,255,.1) 0%, transparent 100%) !important;
      border-left-color: #fff !important;
    }
    .music-track.playing .music-track-title {
      color: #fff !important;
    }
    .tab.active {
      border-bottom-color: #fff !important;
      color: #fff !important;
    }
    .tab.active svg {
      stroke: #fff !important;
    }
    a { color: #ccc; }
    .chat-send-btn:hover,
    .btn-primary:hover,
    .profile-nav-btn.active:hover {
      background: #cfcfcf !important;
    }

    /* ─── Unread last message highlight ─── */
    .chat-item-last--bold { color: var(--text) !important; font-weight: 500; }
    .chat-item-last--typing { color: var(--accent2) !important; font-style: italic; font-weight: 500; }

    /* ─── Lightbox ─── */
    #img-lightbox {
      display: none; position: fixed; inset: 0; z-index: 1200;
      background: rgba(0,0,0,.95); flex-direction: column;
      align-items: center; justify-content: center; user-select: none;
    }
    #img-lightbox.open { display: flex; }
    #lb-topbar {
      position: absolute; top: 0; left: 0; right: 0; z-index: 2;
      display: flex; align-items: center; gap: 8px; padding: 10px 14px;
      background: linear-gradient(rgba(0,0,0,.6), transparent);
    }
    #lb-btn-close {
      width: 36px; height: 36px; border-radius: 50%; border: none;
      background: rgba(255,255,255,.15); color: #fff; font-size: 18px;
      cursor: pointer; display: flex; align-items: center; justify-content: center;
      transition: background .15s;
    }
    #lb-btn-close:hover { background: rgba(255,255,255,.3); }
    #lb-counter { flex: 1; text-align: center; color: rgba(255,255,255,.7); font-size: 13px; }
    #lb-dl {
      width: 36px; height: 36px; border-radius: 50%; border: none;
      background: rgba(255,255,255,.15); color: #fff; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      text-decoration: none; transition: background .15s;
    }
    #lb-dl:hover { background: rgba(255,255,255,.3); }
    #lb-btn-prev, #lb-btn-next {
      position: absolute; top: 50%; transform: translateY(-50%);
      z-index: 2; width: 44px; height: 64px; border: none;
      background: rgba(255,255,255,.1); color: #fff; font-size: 32px;
      cursor: pointer; display: flex; align-items: center; justify-content: center;
      border-radius: 6px; transition: background .15s;
    }
    #lb-btn-prev:hover, #lb-btn-next:hover { background: rgba(255,255,255,.25); }
    #lb-btn-prev { left: 8px; }
    #lb-btn-next { right: 8px; }
    #lb-btn-prev.hidden, #lb-btn-next.hidden { display: none; }
    #lb-stage {
      position: absolute; inset: 0; overflow: hidden;
      display: flex; align-items: center; justify-content: center;
    }
    #lb-img-wrap {
      position: absolute; top: 50%; left: 50%;
      transform-origin: 0 0;
      touch-action: none; will-change: transform;
    }
    #lb-img {
      display: block; max-width: 95vw; max-height: 90vh;
      object-fit: contain; border-radius: 4px;
      pointer-events: none;
    }
    #lb-img.loading { opacity: .4; }

    /* ─── Photo picker ─── */
    .photo-picker-modal {
      position: fixed; inset: 0; z-index: 600; background: rgba(0,0,0,.6);
      display: none; align-items: flex-end; justify-content: center;
      backdrop-filter: blur(4px);
    }
    .photo-picker-modal.show { display: flex; }
    .photo-picker-sheet {
      width: 100%; max-width: 600px; max-height: 88vh;
      background: var(--bg2); border-radius: 20px 20px 0 0;
      display: flex; flex-direction: column; overflow: hidden;
      animation: ppSlideUp .22s ease;
    }
    @keyframes ppSlideUp { from { transform: translateY(40px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
    .photo-picker-header {
      padding: 14px 16px; border-bottom: 1px solid var(--border);
      display: flex; align-items: center; gap: 10px; flex-shrink: 0;
    }
    .photo-picker-title { font-size: 16px; font-weight: 700; flex: 1; }
    .photo-picker-grid {
      display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px;
      overflow-y: auto; flex: 1; padding: 3px;
    }
    .photo-picker-cell {
      position: relative; aspect-ratio: 1; overflow: hidden;
      cursor: pointer; border-radius: 4px; background: var(--bg3);
    }
    .photo-picker-cell img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .photo-picker-cell .pp-check {
      position: absolute; top: 6px; right: 6px; width: 24px; height: 24px;
      border-radius: 50%; border: 2px solid rgba(255,255,255,.7);
      background: rgba(0,0,0,.35); display: flex; align-items: center;
      justify-content: center; font-size: 12px; font-weight: 700; color: #fff;
      transition: all .15s;
    }
    .photo-picker-cell.selected .pp-check {
      background: var(--accent); border-color: var(--accent);
    }
    .photo-picker-cell.selected::after {
      content: ''; position: absolute; inset: 0;
      border: 3px solid var(--accent); border-radius: 4px; pointer-events: none;
    }
    .photo-picker-add-btn {
      aspect-ratio: 1; border-radius: 4px; background: var(--bg3);
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      gap: 6px; cursor: pointer; border: 2px dashed var(--border); color: var(--text3);
      font-size: 12px; transition: border-color .15s, color .15s;
    }
    .photo-picker-add-btn:hover { border-color: var(--accent); color: var(--accent2); }
    .photo-picker-footer {
      padding: 12px 16px; border-top: 1px solid var(--border);
      display: flex; align-items: center; gap: 10px; flex-shrink: 0;
    }
    .photo-picker-sel-info { flex: 1; font-size: 13px; color: var(--text3); }
    .photo-picker-send-btn {
      padding: 9px 22px; border-radius: 16px; background: var(--accent); color: #fff;
      font-size: 14px; font-weight: 600; border: none; cursor: pointer; transition: opacity .15s;
    }
    .photo-picker-send-btn:disabled { opacity: .4; cursor: not-allowed; }

    /* ─── Compose (new chat) panel ─── */
    .compose-panel-content {
      background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius);
      width: 92%; max-width: 460px; max-height: 88vh;
      display: flex; flex-direction: column; overflow: hidden;
    }
    .compose-panel-header {
      padding: 14px 18px; border-bottom: 1px solid var(--border);
      display: flex; align-items: center; gap: 10px; flex-shrink: 0;
    }
    .compose-panel-title { font-size: 16px; font-weight: 700; flex: 1; }
    .compose-back-btn, .compose-close-btn {
      width: 30px; height: 30px; border-radius: 50%; background: var(--bg3);
      color: var(--text2); display: flex; align-items: center; justify-content: center;
      cursor: pointer; border: none; font-size: 16px; flex-shrink: 0;
    }
    .compose-group-card {
      display: flex; align-items: center; gap: 14px; padding: 14px 18px;
      border-bottom: 1px solid var(--border); cursor: pointer; transition: background .15s;
      background: var(--bg2);
    }
    .compose-group-card:hover { background: var(--bg3); }
    .compose-group-icon {
      width: 44px; height: 44px; border-radius: 50%; background: var(--accent-bg);
      color: var(--accent2); display: flex; align-items: center; justify-content: center; flex-shrink: 0;
    }
    .compose-group-text { flex: 1; }
    .compose-group-label { font-size: 14px; font-weight: 600; }
    .compose-group-sub { font-size: 12px; color: var(--text3); margin-top: 2px; }
    .compose-search { padding: 10px 14px; border-bottom: 1px solid var(--border); flex-shrink: 0; }
    .compose-search input {
      width: 100%; padding: 8px 14px; background: var(--bg);
      border: 1px solid var(--border); border-radius: 20px;
      color: var(--text); font-size: 13px; outline: none; font-family: inherit;
    }
    .compose-search input:focus { border-color: var(--accent); }
    .compose-user-list { overflow-y: auto; flex: 1; }
    .compose-user-row {
      display: flex; align-items: center; gap: 12px; padding: 10px 18px;
      cursor: pointer; transition: background .15s; user-select: none;
    }
    .compose-user-row:hover { background: var(--bg3); }
    .compose-user-info { flex: 1; min-width: 0; }
    .compose-user-name { font-size: 14px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .compose-user-sub { font-size: 11px; color: var(--text3); margin-top: 2px; }
    .compose-write-btn {
      padding: 6px 14px; border-radius: 16px; background: var(--accent-bg);
      color: var(--accent2); font-size: 12px; font-weight: 600; cursor: pointer;
      border: 1px solid rgba(255,255,255,.25); white-space: nowrap; flex-shrink: 0;
      transition: background .15s, color .15s;
    }
    .compose-write-btn:hover { background: var(--accent); color: #fff; border-color: var(--accent); }
    .compose-check {
      width: 22px; height: 22px; border-radius: 50%; border: 2px solid var(--border);
      display: flex; align-items: center; justify-content: center; flex-shrink: 0;
      transition: all .15s; color: #fff;
    }
    .compose-check.checked { background: var(--accent); border-color: var(--accent); }
    .compose-group-name-wrap { padding: 12px 14px 0; flex-shrink: 0; }
    .compose-group-name-input {
      width: 100%; padding: 10px 14px; background: var(--bg);
      border: 1px solid var(--border); border-radius: 10px; color: var(--text);
      font-size: 14px; outline: none; font-family: inherit;
    }
    .compose-group-name-input:focus { border-color: var(--accent); }
    .compose-bottom-bar {
      padding: 10px 14px; border-top: 1px solid var(--border);
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      flex-shrink: 0; background: var(--bg2);
    }
    .compose-chip {
      display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px;
      background: var(--accent-bg); border-radius: 12px; font-size: 12px; color: var(--accent2);
    }
    .compose-chip button {
      background: none; border: none; color: var(--text3); cursor: pointer;
      font-size: 15px; padding: 0 2px; line-height: 1;
    }
    .compose-create-btn {
      margin-left: auto; padding: 7px 18px; border-radius: 16px;
      background: var(--accent); color: #fff; font-size: 13px; font-weight: 600;
      border: none; cursor: pointer; white-space: nowrap; flex-shrink: 0; transition: opacity .15s;
    }
    .compose-create-btn:disabled { opacity: .45; cursor: not-allowed; }
  `;
  document.head.appendChild(style);

  // Mobile keyboard handling.
  //
  // Resizing `.chat-layout` from JS on every visualViewport tick (the previous
  // approach) is what caused the visible jumping/collapsing: the keyboard's open
  ///close animation fires many intermediate resize *and* scroll events, and each
  // one triggered a fresh style write + forced scroll-to-bottom, fighting both the
  // keyboard's own animation and the user's manual scrolling.
  //
  // The layout itself no longer needs any JS help: `interactive-widget=resizes-
  // content` (see the <meta name="viewport"> tag) makes the browser shrink the
  // actual layout viewport when the keyboard opens, so `.chat-layout`'s
  // `height: 100dvh` tracks it natively and smoothly, no manual `bottom` math.
  // All that's left to do in JS is the one nicety a real messenger has: jump the
  // message list to the latest message when the user actually taps the input to
  // type — a single, deliberate action tied to a real DOM event, not a guess
  // derived from viewport size deltas.
  document.addEventListener('focusin', (e) => {
    if (window.innerWidth > 768) return;
    if (!e.target.closest || !e.target.closest('#chat-input')) return;
    // Wait for the keyboard's open animation to roughly finish before snapping,
    // so it reads as "the view settled here" rather than another jump.
    setTimeout(scrollChatToBottom, 300);
  });
}

// ═══════════════════════════════════════════════════════
// Messenger — Chat functionality
// ═══════════════════════════════════════════════════════

let chatWs = null;
let chatList = [];
let currentChatId = null;
let currentChatData = null;
let chatMessages = [];
let chatTypingTimeout = null;
let chatTypingUsers = {};
let chatListTypingUsers = {}; // chatId -> { userId: lastTypingTs } — powers the "печатает…" preview in the chat list itself, not just inside an open conversation
let totalUnread = 0;
let recentSentMsgIds = new Set(); // track IDs we already rendered via sendMessage()

// Notification sound (generated short beep)
const chatSoundCtx = typeof AudioContext !== 'undefined' ? new AudioContext() : null;
function playChatSound() {
  if (!chatSoundCtx) return;
  try {
    const doPlay = () => {
      const osc = chatSoundCtx.createOscillator();
      const gain = chatSoundCtx.createGain();
      osc.connect(gain);
      gain.connect(chatSoundCtx.destination);
      osc.frequency.setValueAtTime(880, chatSoundCtx.currentTime);
      osc.frequency.setValueAtTime(1046, chatSoundCtx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.15, chatSoundCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, chatSoundCtx.currentTime + 0.3);
      osc.start(chatSoundCtx.currentTime);
      osc.stop(chatSoundCtx.currentTime + 0.3);
    };
    if (chatSoundCtx.state === 'suspended') {
      chatSoundCtx.resume().then(doPlay);
    } else {
      doPlay();
    }
  } catch {}
}

// Request notification permission
function requestNotifPermission() {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
  }
}

// ═══ WebSocket connection ═══
function connectChatWs() {
  if (!token || chatWs) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  chatWs = new WebSocket(`${proto}://${location.host}/chats/ws?token=${encodeURIComponent(token)}`);

  chatWs.onopen = () => {
    console.log('[Chat WS] Connected');
    // Periodic heartbeat to maintain online status
    if (window._chatPingInterval) clearInterval(window._chatPingInterval);
    window._chatPingInterval = setInterval(() => {
      if (chatWs?.readyState === 1) chatWs.send(JSON.stringify({ type: 'ping' }));
    }, 60000);
  };

  chatWs.onmessage = (e) => {
    try {
      const data = JSON.parse(e.data);
      handleChatWsMessage(data);
    } catch {}
  };

  chatWs.onclose = () => {
    chatWs = null;
    if (token) setTimeout(connectChatWs, 3000);
  };

  chatWs.onerror = () => { chatWs?.close(); };
}

function handleChatWsMessage(data) {
  if (data.type === 'new_message') {
    const msg = data.message;
    // Skip if we already rendered this (sent by us via API, or already in array)
    if (recentSentMsgIds.has(msg.id) || chatMessages.some(m => m.id === msg.id)) {
      recentSentMsgIds.delete(msg.id);
      return;
    }
    // Update chat list entry and bubble to top
    const chatIdx = chatList.findIndex(c => c.id === data.chat_id);
    const chat = chatIdx >= 0 ? chatList[chatIdx] : null;
    if (chat) {
      chat.last_message = { text: msg.text, sender_id: msg.sender_id, created_at: msg.created_at };
      // Bubble to top: remove from current position and prepend
      chatList.splice(chatIdx, 1);
      chatList.unshift(chat);
    }
    // If this chat is open, append message
    if (currentChatId === data.chat_id) {
      chatMessages.push(msg);
      appendMessageToView(msg);
      scrollChatToBottom();
      // Mark as read
      if (msg.sender_id !== currentUser?.id) markMessagesRead(data.chat_id, [msg.id]);
      // No sound when you're already in the chat
      renderChatList();
    } else {
      // Increment unread on both the chat item and the global badge
      if (chat) chat.unread_count = (chat.unread_count || 0) + 1;
      totalUnread++;
      updateUnreadBadge();
      renderChatList();
      // Browser notification + sound (only for messages from others)
      if (msg.sender_id !== currentUser?.id) {
        showChatNotification(data.chat_id, msg);
        playChatSound();
      }
    }
  } else if (data.type === 'typing') {
    if (data.user_id !== currentUser?.id) {
      // Update the "печатает…" preview on the chat-list item — works for every
      // chat, not just the one currently open (matches the always-on online-dot).
      markChatListTyping(data.chat_id, data.user_id);
      if (data.chat_id === currentChatId) showTypingIndicator(data.user_id);
    }
  } else if (data.type === 'read') {
    // Update read receipts UI
    if (data.user_id !== currentUser?.id && data.message_ids) {
      data.message_ids.forEach(mid => {
        const msgEl = document.querySelector(`.chat-msg[data-msg-id="${mid}"] .msg-check`);
        if (msgEl && !msgEl.classList.contains('read')) {
          msgEl.classList.add('read');
          msgEl.textContent = '✓✓';
          msgEl.title = 'Прочитано';
        }
        // Update in chatMessages array too
        const m = chatMessages.find(m => m.id === mid);
        if (m && m.read_by && !m.read_by.includes(data.user_id)) m.read_by.push(data.user_id);
      });
    }
  } else if (data.type === 'message_edited') {
    const m = chatMessages.find(m => m.id === data.message_id);
    if (m) { m.text = data.text; m.is_edited = true; }
    if (currentChatId === data.chat_id) {
      const msgEl = document.querySelector(`.chat-msg[data-msg-id="${data.message_id}"]`);
      if (msgEl) {
        const textEl = msgEl.querySelector('.chat-msg-text');
        if (textEl) textEl.textContent = data.text;
        else {
          const timeEl = msgEl.querySelector('.chat-msg-time');
          if (timeEl) timeEl.insertAdjacentHTML('beforebegin', `<div class="chat-msg-text">${esc(data.text)}</div>`);
        }
        const timeEl = msgEl.querySelector('.chat-msg-time');
        if (timeEl && !timeEl.querySelector('.msg-edited-badge')) {
          timeEl.insertAdjacentHTML('afterbegin', '<span class="msg-edited-badge" title="Изменено">изм. </span>');
        }
      }
    }
  } else if (data.type === 'message_deleted') {
    if (currentChatId === data.chat_id) {
      document.querySelector(`.chat-msg[data-msg-id="${data.message_id}"]`)?.remove();
      chatMessages = chatMessages.filter(m => m.id !== data.message_id);
    }
  } else if (data.type === 'user_online' || data.type === 'user_offline') {
    const isOnline = data.type === 'user_online';
    const uid = data.user_id;
    // Update chat list
    chatList.forEach(c => {
      if (c.other_user?.id === uid) c.other_user.is_online = isOnline;
    });
    // Update dot in chat list sidebar
    document.querySelectorAll(`.chat-item[data-other-id="${uid}"] .online-dot`).forEach(el => el.remove());
    if (isOnline) {
      document.querySelectorAll(`.chat-item[data-other-id="${uid}"] .chat-item-avatar`).forEach(el => {
        el.insertAdjacentHTML('beforeend', '<span class="online-dot"></span>');
      });
    }
    // Update chat header if this chat is open
    if (currentChatData?.other_user?.id === uid) {
      currentChatData.other_user.is_online = isOnline;
      const headerAvatar = $('chat-header-avatar');
      const headerStatus = $('chat-header-status');
      if (headerAvatar) {
        headerAvatar.querySelector('.online-dot')?.remove();
        if (isOnline) headerAvatar.insertAdjacentHTML('beforeend', '<span class="online-dot"></span>');
      }
      if (headerStatus) headerStatus.textContent = isOnline ? 'в сети' : '';
    }
    // Update allUsersCache
    if (allUsersCache) {
      const u = allUsersCache.find(u => u.id === uid);
      if (u) u.is_online = isOnline;
    }
  }
}

function showChatNotification(chatId, msg) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const chat = chatList.find(c => c.id === chatId);
  const senderName = msg.sender_name || 'Сообщение';
  const title = chat?.type === 'group' ? `${chat.name} — ${senderName}` : senderName;
  const body = msg.text ? msg.text.substring(0, 100) : (msg.attachments?.length ? '📎 Вложение' : '');
  const notif = new Notification(title, {
    body,
    icon: '/favicon.ico',
    tag: `chat-${chatId}`,
    requireInteraction: false,
  });
  notif.onclick = () => {
    window.focus();
    switchTab('chats');
    openChat(chatId);
    notif.close();
  };
}

function showTypingIndicator(userId) {
  chatTypingUsers[userId] = Date.now();
  renderTypingIndicator();
  setTimeout(() => {
    if (Date.now() - (chatTypingUsers[userId] || 0) > 3000) {
      delete chatTypingUsers[userId];
      renderTypingIndicator();
    }
  }, 3500);
}

function renderTypingIndicator() {
  const el = document.getElementById('chat-typing');
  if (!el) return;
  const names = Object.keys(chatTypingUsers);
  el.textContent = names.length ? 'печатает...' : '';
}

// ═══ "печатает…" preview on chat-list items (works for the whole list, not
// just an open conversation — same idea as the always-live online-dot) ═══
function markChatListTyping(chatId, userId) {
  if (!chatListTypingUsers[chatId]) chatListTypingUsers[chatId] = {};
  chatListTypingUsers[chatId][userId] = Date.now();
  updateChatItemPreview(chatId);
  setTimeout(() => {
    const ts = chatListTypingUsers[chatId]?.[userId];
    if (ts && Date.now() - ts > 3000) {
      delete chatListTypingUsers[chatId][userId];
      updateChatItemPreview(chatId);
    }
  }, 3500);
}

function updateChatItemPreview(chatId) {
  const el = document.querySelector(`.chat-item[data-chat-id="${chatId}"] .chat-item-last`);
  if (!el) return;
  const isTyping = !!Object.keys(chatListTypingUsers[chatId] || {}).length;
  el.classList.toggle('chat-item-last--typing', isTyping);
  if (isTyping) {
    el.textContent = 'печатает…';
  } else {
    const c = chatList.find(c => c.id === chatId);
    const lastMsg = c?.last_message ? c.last_message.text : '';
    el.textContent = lastMsg.substring(0, 50);
  }
}

// ═══ Chat tab ═══
function renderChatSection() {
  const section = $('section-chats');
  if (!section) return;
  if (!currentUser) {
    section.innerHTML = '<div class="empty-state"><p>Войдите, чтобы использовать чаты</p><button class="btn-primary" onclick="showAuthModal(\'login\')">Войти</button></div>';
    return;
  }

  section.innerHTML = `
    <div class="chat-layout">
      <div class="chat-sidebar" id="chat-sidebar">
        <div class="chat-sidebar-header">
          <h3>Чаты</h3>
          <button class="ctrl-btn" onclick="showNewChatModal()" title="Написать">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
          </button>
        </div>
        <div class="chat-search"><input type="text" placeholder="Поиск чатов..." oninput="filterChats(this.value)"></div>
        <div class="chat-list" id="chat-list"></div>
      </div>
      <div class="chat-main hidden-mobile" id="chat-main">
        <div class="chat-empty">
          <img src="/chat-icon.png" class="chat-empty-icon" alt="">
          <p>Выберите чат или создайте новый</p>
        </div>
      </div>
    </div>
  `;
  loadChats();
}

async function loadChats() {
  try {
    const res = await api('GET', '/chats');
    chatList = res.chats || [];
    renderChatList();
    loadUnreadCount();
  } catch (e) { console.error('loadChats', e); }
}

async function loadUnreadCount() {
  if (!token) return;
  try {
    const res = await api('GET', '/chats/unread');
    totalUnread = res.unread_count || 0;
    updateUnreadBadge();
  } catch {}
}

function updateUnreadBadge() {
  const badge = document.getElementById('chat-tab-badge');
  if (badge) {
    badge.textContent = totalUnread > 0 ? totalUnread : '';
    badge.style.display = totalUnread > 0 ? 'inline-flex' : 'none';
  }
}

function renderChatList(filter) {
  const list = $('chat-list');
  if (!list) return;
  let chats = chatList;
  if (filter) {
    const q = filter.toLowerCase();
    chats = chats.filter(c => {
      const name = c.type === 'group' ? c.name : (c.other_user?.display_name || c.other_user?.username || '');
      return name.toLowerCase().includes(q);
    });
  }
  if (!chats.length) {
    list.innerHTML = '<div class="empty-state" style="padding:24px"><p>Нет чатов</p></div>';
    return;
  }
  list.innerHTML = chats.map(c => {
    const isGroup = c.type === 'group';
    const name = isGroup ? c.name : (c.other_user?.display_name || c.other_user?.username || 'Чат');
    const avatar = isGroup ? (c.name || 'G')[0].toUpperCase() : (c.other_user?.avatar ? `<img src="${c.other_user.avatar}" alt="">` : (name[0] || '?').toUpperCase());
    const isOnline = !isGroup && c.other_user?.is_online;
    const isTyping = !!Object.keys(chatListTypingUsers[c.id] || {}).length;
    const lastMsg = c.last_message ? c.last_message.text : '';
    const lastTime = c.last_message ? fmtChatTime(c.last_message.created_at) : '';
    const unread = c.unread_count || 0;
    return `
      <div class="chat-item${currentChatId === c.id ? ' active' : ''}" onclick="openChat('${c.id}')" data-chat-id="${c.id}" data-other-id="${c.other_user?.id || ''}">
        <div class="chat-item-avatar">${typeof avatar === 'string' && avatar.startsWith('<') ? avatar : esc(avatar)}${isOnline ? '<span class="online-dot"></span>' : ''}</div>
        <div class="chat-item-info">
          <div class="chat-item-name">${esc(name)}</div>
          <div class="chat-item-last${unread ? ' chat-item-last--bold' : ''}${isTyping ? ' chat-item-last--typing' : ''}">${isTyping ? 'печатает…' : esc(lastMsg.substring(0, 50))}</div>
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0">
          <div class="chat-item-time">${lastTime}</div>
          ${unread ? `<span class="chat-unread-badge">${unread > 99 ? '99+' : unread}</span>` : ''}
        </div>
      </div>`;
  }).join('');
}

function filterChats(q) { renderChatList(q); }

function fmtChatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const diff = now - d;
  if (diff < 86400000 && d.getDate() === now.getDate()) {
    return d.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
  }
  if (diff < 604800000) {
    return d.toLocaleDateString('ru', { weekday: 'short' });
  }
  return d.toLocaleDateString('ru', { day: 'numeric', month: 'short' });
}

// ═══ Open chat ═══
async function openChat(chatId, fromRoute) {
  currentChatId = chatId;
  // Clear unread indicator for this chat
  const _oc = chatList.find(c => c.id === chatId);
  if (_oc && _oc.unread_count) {
    totalUnread = Math.max(0, totalUnread - (_oc.unread_count || 0));
    _oc.unread_count = 0;
    updateUnreadBadge();
  }
  renderChatList(); // highlight active
  const main = $('chat-main');
  main.innerHTML = '<div class="loader-wrap"><div class="loader"></div></div>';

  // Mobile: hide the chat list, show the conversation full-screen (covering the
  // bottom nav — same idea as opening a conversation in any messenger app).
  const sidebar = $('chat-sidebar');
  if (window.innerWidth <= 768) {
    sidebar?.classList.add('hidden-mobile');
    main?.classList.remove('hidden-mobile');
    document.querySelector('.chat-layout')?.classList.add('conversation-open');
  }

  // Push a real history entry for this conversation (unless we're here *because*
  // of a hash/back-forward navigation) so a back gesture/button steps back to the
  // chat list — like a messenger's back button — instead of leaving the app.
  if (!fromRoute && location.hash.slice(1) !== `chats/${chatId}`) {
    location.hash = `chats/${chatId}`;
  }

  try {
    const chat = await api('GET', `/chats/${chatId}`);
    currentChatData = chat;
    const isGroup = chat.type === 'group';
    const name = isGroup ? chat.name : (chat.other_user?.display_name || chat.other_user?.username || 'Чат');
    const memberCount = (chat.members || []).length;

    main.innerHTML = `
      <div class="chat-main-header">
        <button class="ctrl-btn chat-back-btn" onclick="chatBackButtonClick()" style="display:none" title="Назад">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>
        </button>
        <div class="chat-item-avatar" id="chat-header-avatar">${isGroup ? esc((chat.name || 'G')[0].toUpperCase()) : (chat.other_user?.avatar ? `<img src="${chat.other_user.avatar}" alt="">` : esc((name[0] || '?').toUpperCase()))}${!isGroup && chat.other_user?.is_online ? '<span class="online-dot"></span>' : ''}</div>
        <div class="chat-main-header-info" ${!isGroup ? `onclick="showUserProfile('${chat.other_user?.id}')" style="cursor:pointer"` : ''}>
          <div class="chat-main-header-name">${esc(name)}</div>
          <div class="chat-main-header-status" id="chat-header-status">${isGroup ? `${memberCount} участников` : (chat.other_user?.is_online ? 'в сети' : '')}</div>
        </div>
        ${isGroup ? `<button class="ctrl-btn" onclick="showGroupInfo('${chatId}')" title="Инфо">
          ${ICONS.info}
        </button>` : ''}
        <button class="ctrl-btn" onclick="toggleChatMenu('${chatId}')" title="Меню">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/></svg>
        </button>
      </div>
      <div class="chat-messages" id="chat-messages"></div>
      <div class="chat-typing" id="chat-typing"></div>
      <div class="chat-attach-preview" id="chat-attach-preview" style="display:none"></div>
      <div class="chat-input-area">
        <button class="ctrl-btn" onclick="showChatAttachMenu()" title="Прикрепить">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>
        </button>
        <textarea id="chat-input" rows="1" placeholder="Сообщение..." onkeydown="chatInputKeydown(event)" oninput="chatInputResize(this); sendTyping()"></textarea>
        <button class="chat-send-btn" onpointerdown="event.preventDefault()" onclick="sendMessage()" title="Отправить">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>
        </button>
        <input type="file" id="chat-file-input" style="display:none" onchange="handleChatFileUpload(this)" multiple>
      </div>
    `;

    // Show back button on mobile
    if (window.innerWidth <= 768) {
      main.querySelector('.chat-back-btn').style.display = 'flex';
    }

    await loadMessages(chatId);
    initChatDateFloat();
    applySavedWallpaper(chatId);
    initMsgContextMenu();
    // Restore playing state for chat audio player if still playing
    _restoreChatAudioUI();
  } catch (e) { main.innerHTML = `<div class="chat-empty"><p>${esc(e.message)}</p></div>`; }
}

function closeChatView() {
  currentChatId = null;
  const sidebar = $('chat-sidebar');
  const main = $('chat-main');
  sidebar?.classList.remove('hidden-mobile');
  main?.classList.add('hidden-mobile');
  document.querySelector('.chat-layout')?.classList.remove('conversation-open');
  main.innerHTML = `<div class="chat-empty">
    <img src="/chat-icon.png" class="chat-empty-icon" alt="">
    <p>Выберите чат или создайте новый</p>
  </div>`;
}

function chatBackButtonClick() {
  // openChat() pushed a `chats/<id>` history entry for this conversation, so
  // popping it (history.back()) is what makes a hardware/gesture back action
  // land here too — both should behave identically, like a real messenger.
  if (location.hash.slice(1).startsWith('chats/')) {
    history.back();
  } else {
    closeChatView();
  }
}

async function loadMessages(chatId) {
  const container = $('chat-messages');
  if (!container) return;
  try {
    const res = await api('GET', `/chats/${chatId}/messages?limit=50`);
    chatMessages = res.messages || [];
    container.innerHTML = '';
    let lastDate = '';
    chatMessages.forEach(msg => {
      const msgDate = fmtChatDate(msg.created_at);
      if (msgDate !== lastDate) {
        lastDate = msgDate;
        container.innerHTML += `<div class="chat-date-separator">${msgDate}</div>`;
      }
      container.innerHTML += renderMessage(msg);
    });
    scrollChatToBottom();
    // Mark all as read
    const unreadIds = chatMessages.filter(m => m.sender_id !== currentUser?.id && !(m.read_by || []).includes(currentUser?.id)).map(m => m.id);
    if (unreadIds.length) markMessagesRead(chatId, unreadIds);
  } catch (e) { container.innerHTML = `<p style="color:var(--text3);text-align:center">${esc(e.message || 'Ошибка')}</p>`; }
}

function fmtChatDate(iso) {
  if (!iso) return '';
  // Server stores MSK (UTC+3). Extract date in MSK to avoid timezone shift issues.
  const mskOff = 3 * 60 * 60 * 1000;
  const d = new Date(new Date(iso).getTime() + mskOff);
  const msgKey = d.getUTCFullYear() + '-' + String(d.getUTCMonth()+1).padStart(2,'0') + '-' + String(d.getUTCDate()).padStart(2,'0');
  const now = new Date(Date.now() + mskOff);
  const todayKey = now.getUTCFullYear() + '-' + String(now.getUTCMonth()+1).padStart(2,'0') + '-' + String(now.getUTCDate()).padStart(2,'0');
  if (msgKey === todayKey) return 'Сегодня';
  // Yesterday
  const yest = new Date(now.getTime() - 86400000);
  const yestKey = yest.getUTCFullYear() + '-' + String(yest.getUTCMonth()+1).padStart(2,'0') + '-' + String(yest.getUTCDate()).padStart(2,'0');
  if (msgKey === yestKey) return 'Вчера';
  return d.toLocaleDateString('ru', { day: 'numeric', month: 'long', year: d.getUTCFullYear() !== now.getUTCFullYear() ? 'numeric' : undefined });
}

function renderAttachment(a, pending) {
  const ext = (a.url || '').split('.').pop().toLowerCase().split('?')[0];
  const imgExts = ['jpg','jpeg','png','gif','webp','bmp','svg'];
  const vidExts = ['mp4','webm','mov','avi','mkv'];
  const audExts = ['mp3','ogg','wav','flac','m4a','aac'];
  let type = a.type;
  if (!type || type === 'file') {
    if (imgExts.includes(ext)) type = 'image';
    else if (vidExts.includes(ext)) type = 'video';
    else if (audExts.includes(ext)) type = 'audio';
  }

  if (type === 'image') {
    const clickAttr = pending ? '' : `onclick="openLightbox('${esc(a.url)}')"`;
    return `<div class="chat-img-wrap" ${clickAttr} style="${pending ? 'cursor:default' : ''}">
      <img src="${esc(a.url)}" alt="${esc(a.name || '')}" loading="lazy">
      ${pending ? '' : `<div class="chat-img-overlay"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg></div>`}
    </div>`;
  }

  if (type === 'video') {
    const SVG_PLAY  = `<svg viewBox="0 0 48 48" width="28" height="28" fill="none"><polygon points="17,13 36,24 17,35" fill="#fff"/></svg>`;
    const SVG_PAUSE = `<svg viewBox="0 0 48 48" width="28" height="28" fill="none"><rect x="12" y="12" width="9" height="24" rx="2" fill="#fff"/><rect x="27" y="12" width="9" height="24" rx="2" fill="#fff"/></svg>`;
    const SVG_DL    = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
    const SVG_FS    = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 00-2 2v3M16 3h3a2 2 0 012 2v3M8 21H5a2 2 0 01-2-2v-3M16 21h3a2 2 0 002-2v-3"/></svg>`;
    return `<div class="chat-video-wrap cvp-paused">
      <video src="${esc(a.url)}" preload="metadata" playsinline class="cvp-video"></video>
      <div class="cvp-overlay" onclick="cvpTap(this)">
        <button class="cvp-center-btn" onclick="event.stopPropagation(); cvpCenterBtn(this)">
          <span class="cvp-icon-play">${SVG_PLAY}</span>
          <span class="cvp-icon-pause" style="display:none">${SVG_PAUSE}</span>
        </button>
      </div>
      <div class="cvp-controls" onclick="event.stopPropagation()">
        <div class="cvp-progress-wrap">
          <div class="cvp-track"></div>
          <div class="cvp-progress-played"></div>
        </div>
        <span class="cvp-time">0:00</span>
        <button class="cvp-fs" onclick="event.stopPropagation(); cvpFullscreen(this)" title="На весь экран">
          ${SVG_FS}
        </button>
        <a href="${esc(a.url)}" download="${esc(a.name||'video')}" class="cvp-dl" title="Скачать">
          ${SVG_DL}
        </a>
      </div>
    </div>`;
  }

  if (type === 'audio') {
    return `<div class="chat-audio-player">
      <button class="cap-btn" onclick="toggleChatAudio(this.closest('.chat-audio-player'))">
        <svg class="cap-play-icon" viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><polygon points="6,4 20,12 6,20"/></svg>
        <svg class="cap-pause-icon" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" style="display:none"><rect x="5" y="4" width="4" height="16" rx="1"/><rect x="15" y="4" width="4" height="16" rx="1"/></svg>
      </button>
      <div class="cap-body">
        <div class="cap-name">${esc(a.name || 'Аудио')}</div>
        <div class="cap-progress-wrap" onclick="seekChatAudio(this.closest('.chat-audio-player'), event)">
          <div class="cap-progress-bar"><div class="cap-progress-fill"></div></div>
        </div>
        <div class="cap-time-row"><span class="cap-cur">0:00</span><span class="cap-dur"></span></div>
      </div>
      <a href="${esc(a.url)}" download="${esc(a.name||'audio')}" class="cap-dl" title="Скачать">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
      </a>
      <audio src="${esc(a.url)}" preload="metadata" style="display:none"></audio>
    </div>`;
  }

  // Generic file
  return `<div class="chat-file-wrap">
    <div class="chat-file-icon"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></div>
    <div class="chat-file-info">
      <div class="chat-file-name">${esc(a.name || 'Файл')}</div>
      ${a.size ? `<div class="chat-file-size">${formatFileSize(a.size)}</div>` : ''}
    </div>
    <a href="${esc(a.url)}" download="${esc(a.name||'file')}" class="chat-file-dl" title="Скачать">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
    </a>
  </div>`;
}

function renderMessage(msg) {
  const isMine = msg.sender_id === currentUser?.id;
  const time = new Date(msg.created_at).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
  const isGroup = currentChatData?.type === 'group';
  const isPending = !!msg._pending;

  let attachHtml = '';
  if (msg.attachments && msg.attachments.length) {
    attachHtml = msg.attachments.map(a => renderAttachment(a, isPending)).join('');
  }

  const readByOthers = isMine && (msg.read_by || []).some(uid => uid !== currentUser?.id);
  const checkIcon = isMine ? (readByOthers
    ? '<span class="msg-check read" title="Прочитано">✓✓</span>'
    : '<span class="msg-check" title="Отправлено">✓</span>') : '';

  const replyHtml = msg.reply_to ? `<div class="msg-reply-quote" onclick="scrollToMessage('${msg.reply_to.id}')">
    <span class="reply-name">${esc(msg.reply_to.sender_name || '')}</span>
    <span class="reply-text">${esc(msg.reply_to.text || '')}</span>
  </div>` : '';

  const quickReplyBtn = isPending ? '' : `<button class="msg-quick-reply" onclick="event.stopPropagation(); replyToMessage('${msg.id}')" title="Ответить">
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 00-4-4H4"/></svg>
  </button>`;

  // Circular upload progress overlay (only for pending messages)
  const C = 125.66; // 2 * π * 20
  const pendingOverlay = isPending ? `
    <div class="msg-upload-overlay" id="msg-progress-${msg.id}">
      <svg class="msg-progress-ring" viewBox="0 0 50 50" width="52" height="52">
        <circle cx="25" cy="25" r="20" fill="none" stroke="rgba(255,255,255,.25)" stroke-width="3.5"/>
        <circle class="ring-fill" cx="25" cy="25" r="20" fill="none" stroke="#fff" stroke-width="3.5"
          stroke-dasharray="${C}" stroke-dashoffset="${C}" stroke-linecap="round"
          transform="rotate(-90 25 25)" style="transition:stroke-dashoffset .1s linear"/>
        <text x="25" y="30" text-anchor="middle" fill="white" font-size="11" font-weight="700" font-family="sans-serif">0%</text>
      </svg>
    </div>` : '';

  return `<div class="chat-msg ${isMine ? 'sent' : 'received'}" data-msg-id="${msg.id}">
    ${quickReplyBtn}
    ${!isMine && isGroup ? `<div class="chat-msg-sender">${esc(msg.sender_name || '')}</div>` : ''}
    ${replyHtml}
    ${attachHtml}
    ${msg.text ? `<div class="chat-msg-text">${esc(msg.text)}</div>` : ''}
    <span class="chat-msg-time">${time}${msg.is_edited ? ' <span class="msg-edited-badge" title="Изменено">изм.</span>' : ''} ${checkIcon}</span>
    ${pendingOverlay}
  </div>`;
}

// ═══ Lightbox ═══
// ═══ Lightbox — zoom / pan / swipe / navigate ════════════════════════════════
const _lb = {
  imgs: [], idx: 0,
  scale: 1, panX: 0, panY: 0,
  dragging: false, dragStartX: 0, dragStartY: 0, dragPanX: 0, dragPanY: 0,
  ptrs: new Map(), pinchDist0: 0, pinchScale0: 1,
  swipeStartX: 0, swipeStartY: 0, swipeTracking: false,
  dblTapTime: 0,
};

function _lbGetChatImages() {
  const imgs = [];
  const imgExts = ['jpg','jpeg','png','gif','webp','bmp','avif','svg'];
  chatMessages.forEach(msg => {
    (msg.attachments || []).forEach(a => {
      const ext = (a.url || '').split('.').pop().toLowerCase().split('?')[0];
      let t = a.type;
      if (!t || t === 'file') { if (imgExts.includes(ext)) t = 'image'; }
      if (t === 'image') imgs.push(a.url);
    });
  });
  return imgs;
}

function openLightbox(url, allImgs) {
  _lb.imgs = allImgs || _lbGetChatImages();
  if (!_lb.imgs.includes(url)) _lb.imgs = [url];
  _lb.idx = _lb.imgs.indexOf(url);
  _lbShow();
}

function _lbShow() {
  const lb = document.getElementById('img-lightbox');
  if (!lb) return;
  lb.classList.add('open');
  document.body.style.overflow = 'hidden';
  _lbReset();
  _lbLoadCurrent();
  _lbUpdateNav();
  lb.onkeydown = null; // remove old
  // Keyboard
  window._lbKeyHandler = (e) => {
    if (!lb.classList.contains('open')) return;
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowLeft') lbNavigate(-1);
    if (e.key === 'ArrowRight') lbNavigate(1);
  };
  document.addEventListener('keydown', window._lbKeyHandler);
  _lbBindPointer();
}

function _lbReset() {
  _lb.scale = 1; _lb.panX = 0; _lb.panY = 0;
  _lbApplyTransform(false);
}

function _lbLoadCurrent() {
  const img = document.getElementById('lb-img');
  const dl = document.getElementById('lb-dl');
  const url = _lb.imgs[_lb.idx];
  if (!img || !url) return;
  img.classList.add('loading');
  img.onload = () => img.classList.remove('loading');
  img.src = url;
  if (dl) { dl.href = url; dl.download = url.split('/').pop().split('?')[0] || 'image'; }
  // counter
  const ctr = document.getElementById('lb-counter');
  if (ctr) ctr.textContent = _lb.imgs.length > 1 ? `${_lb.idx + 1} / ${_lb.imgs.length}` : '';
}

function _lbUpdateNav() {
  document.getElementById('lb-btn-prev')?.classList.toggle('hidden', _lb.idx === 0 || _lb.imgs.length <= 1);
  document.getElementById('lb-btn-next')?.classList.toggle('hidden', _lb.idx === _lb.imgs.length - 1 || _lb.imgs.length <= 1);
}

function lbNavigate(dir) {
  const next = _lb.idx + dir;
  if (next < 0 || next >= _lb.imgs.length) return;
  _lb.idx = next;
  _lbReset();
  _lbLoadCurrent();
  _lbUpdateNav();
}

function closeLightbox() {
  const lb = document.getElementById('img-lightbox');
  if (!lb) return;
  lb.classList.remove('open');
  document.body.style.overflow = '';
  if (window._lbKeyHandler) document.removeEventListener('keydown', window._lbKeyHandler);
  const img = document.getElementById('lb-img');
  if (img) img.src = '';
  _lb.ptrs.clear();
}

function _lbBgClick(e) {
  if (e.target === document.getElementById('lb-stage') || e.target === document.getElementById('img-lightbox')) {
    if (_lb.scale <= 1 && !_lb.dragging) closeLightbox();
  }
}

// ─ Apply CSS transform ─
function _lbApplyTransform(animate) {
  const wrap = document.getElementById('lb-img-wrap');
  if (!wrap) return;
  wrap.style.transition = animate ? 'transform .2s ease' : 'none';
  // Keep translate so center of image is at center of screen
  wrap.style.transform = `translate(calc(-50% + ${_lb.panX}px), calc(-50% + ${_lb.panY}px)) scale(${_lb.scale})`;
}

// ─ Clamp pan so image can't go off-screen ─
function _lbClampPan() {
  const img = document.getElementById('lb-img');
  if (!img) return;
  const W = window.innerWidth, H = window.innerHeight;
  const iw = img.offsetWidth * _lb.scale;
  const ih = img.offsetHeight * _lb.scale;
  const maxX = Math.max(0, (iw - W) / 2);
  const maxY = Math.max(0, (ih - H) / 2);
  _lb.panX = Math.max(-maxX, Math.min(maxX, _lb.panX));
  _lb.panY = Math.max(-maxY, Math.min(maxY, _lb.panY));
}

// ─ Pointer events ─
function _lbBindPointer() {
  const stage = document.getElementById('lb-stage');
  if (!stage || stage._lbBound) return;
  stage._lbBound = true;

  stage.addEventListener('pointerdown', _lbOnDown, { passive: false });
  stage.addEventListener('pointermove', _lbOnMove, { passive: false });
  stage.addEventListener('pointerup', _lbOnUp, { passive: false });
  stage.addEventListener('pointercancel', _lbOnUp, { passive: false });
  stage.addEventListener('wheel', _lbOnWheel, { passive: false });
  stage.addEventListener('dblclick', _lbDblClick);
  stage.addEventListener('click', _lbBgClick);
}

function _lbPinchDist(p1, p2) {
  return Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY);
}

function _lbOnDown(e) {
  e.preventDefault();
  _lb.ptrs.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
  const stage = e.currentTarget;
  stage.setPointerCapture(e.pointerId);

  if (_lb.ptrs.size === 1) {
    _lb.dragging = false;
    _lb.swipeStartX = e.clientX; _lb.swipeStartY = e.clientY;
    _lb.swipeTracking = true;
    _lb.dragPanX = _lb.panX; _lb.dragPanY = _lb.panY;
    _lb.dragStartX = e.clientX; _lb.dragStartY = e.clientY;
  } else if (_lb.ptrs.size === 2) {
    _lb.swipeTracking = false;
    const pts = [..._lb.ptrs.values()];
    _lb.pinchDist0 = _lbPinchDist(pts[0], pts[1]);
    _lb.pinchScale0 = _lb.scale;
  }
}

function _lbOnMove(e) {
  e.preventDefault();
  _lb.ptrs.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });

  if (_lb.ptrs.size === 2) {
    // Pinch zoom
    const pts = [..._lb.ptrs.values()];
    const dist = _lbPinchDist(pts[0], pts[1]);
    _lb.scale = Math.max(1, Math.min(5, _lb.pinchScale0 * (dist / _lb.pinchDist0)));
    if (_lb.scale <= 1) { _lb.panX = 0; _lb.panY = 0; }
    _lbApplyTransform(false);
  } else if (_lb.ptrs.size === 1) {
    const dx = e.clientX - _lb.dragStartX;
    const dy = e.clientY - _lb.dragStartY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) _lb.dragging = true;
    if (_lb.scale > 1) {
      // Pan
      _lb.panX = _lb.dragPanX + dx;
      _lb.panY = _lb.dragPanY + dy;
      _lbClampPan();
      _lbApplyTransform(false);
    }
  }
}

function _lbOnUp(e) {
  e.preventDefault();
  const wasSwipe = _lb.ptrs.size === 1 && _lb.swipeTracking && _lb.scale <= 1;
  _lb.ptrs.delete(e.pointerId);

  if (wasSwipe && _lb.dragging) {
    const dx = e.clientX - _lb.swipeStartX;
    if (Math.abs(dx) > 60) {
      lbNavigate(dx < 0 ? 1 : -1);
    }
  }
  if (_lb.ptrs.size === 0) {
    _lb.dragging = false; _lb.swipeTracking = false;
    _lbClampPan();
    _lbApplyTransform(true);
  }
}

function _lbOnWheel(e) {
  e.preventDefault();
  const delta = e.deltaY < 0 ? 1.15 : 0.87;
  const newScale = Math.max(1, Math.min(5, _lb.scale * delta));
  if (newScale === 1) { _lb.panX = 0; _lb.panY = 0; }
  _lb.scale = newScale;
  _lbApplyTransform(false);
}

function _lbDblClick(e) {
  if (_lb.scale > 1) {
    _lb.scale = 1; _lb.panX = 0; _lb.panY = 0;
  } else {
    _lb.scale = 2.5;
    // Zoom towards click point
    const stage = document.getElementById('lb-stage');
    if (stage) {
      const r = stage.getBoundingClientRect();
      _lb.panX = -(e.clientX - r.left - r.width / 2) * (_lb.scale - 1) / _lb.scale;
      _lb.panY = -(e.clientY - r.top - r.height / 2) * (_lb.scale - 1) / _lb.scale;
    }
  }
  _lbApplyTransform(true);
}

// ═══ Chat custom video player ═══
// ── YouTube-style chat video player ──────────────────────────────────────────

function _cvpInit(wrap) {
  if (wrap._cvpInited) return;
  wrap._cvpInited = true;

  const video = wrap.querySelector('.cvp-video');
  const progress = wrap.querySelector('.cvp-progress-played');
  const timeEl   = wrap.querySelector('.cvp-time');
  const progWrap = wrap.querySelector('.cvp-progress-wrap');
  const iconPlay  = wrap.querySelector('.cvp-icon-play');
  const iconPause = wrap.querySelector('.cvp-icon-pause');

  function setIcons(playing) {
    if (iconPlay)  iconPlay.style.display  = playing ? 'none' : '';
    if (iconPause) iconPause.style.display = playing ? ''     : 'none';
  }

  function showControls() {
    wrap.classList.add('cvp-show');
    clearTimeout(wrap._cvpHide);
    if (!video.paused) {
      wrap._cvpHide = setTimeout(() => wrap.classList.remove('cvp-show'), 3000);
    }
  }

  video.addEventListener('play', () => {
    wrap.classList.remove('cvp-paused');
    setIcons(true);
    showControls();
  });
  video.addEventListener('pause', () => {
    clearTimeout(wrap._cvpHide);
    wrap.classList.remove('cvp-show');
    wrap.classList.add('cvp-paused');
    setIcons(false);
  });
  video.addEventListener('ended', () => {
    wrap.classList.remove('cvp-show');
    wrap.classList.add('cvp-paused');
    setIcons(false);
    if (progress) progress.style.width = '0%';
    if (timeEl)   timeEl.textContent = '0:00';
  });
  video.addEventListener('timeupdate', () => {
    if (!video.duration) return;
    if (progress) progress.style.width = ((video.currentTime / video.duration) * 100) + '%';
    if (timeEl)   timeEl.textContent = fmtDur(video.currentTime);
  });

  if (progWrap) {
    progWrap.addEventListener('click', e => {
      const r = progWrap.getBoundingClientRect();
      video.currentTime = ((e.clientX - r.left) / r.width) * (video.duration || 0);
      e.stopPropagation();
      showControls();
    });
  }
}

// Tap on the overlay: play if paused, else show/toggle controls
function cvpTap(overlay) {
  const wrap  = overlay.closest('.chat-video-wrap');
  const video = wrap?.querySelector('.cvp-video');
  if (!wrap || !video) return;
  _cvpInit(wrap);

  if (video.paused) {
    document.querySelectorAll('.cvp-video').forEach(v => { if (v !== video) v.pause(); });
    video.play().catch(() => {});
  } else {
    // Toggle controls visibility
    if (wrap.classList.contains('cvp-show')) {
      clearTimeout(wrap._cvpHide);
      wrap.classList.remove('cvp-show');
    } else {
      wrap.classList.add('cvp-show');
      clearTimeout(wrap._cvpHide);
      wrap._cvpHide = setTimeout(() => wrap.classList.remove('cvp-show'), 3000);
    }
  }
}

// Expand a chat video to native fullscreen (rotates with the device, uses
// the OS's own video controls once expanded — standard <video> fullscreen).
function cvpFullscreen(btn) {
  const wrap  = btn.closest('.chat-video-wrap');
  const video = wrap?.querySelector('.cvp-video');
  if (!video) return;
  _cvpInit(wrap);
  if (video.requestFullscreen) video.requestFullscreen().catch(() => {});
  else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iOS Safari
  else if (video.webkitRequestFullscreen) video.webkitRequestFullscreen();
}

// Tap the center play/pause button
function cvpCenterBtn(btn) {
  const wrap  = btn.closest('.chat-video-wrap');
  const video = wrap?.querySelector('.cvp-video');
  if (!wrap || !video) return;
  _cvpInit(wrap);
  if (video.paused) {
    document.querySelectorAll('.cvp-video').forEach(v => { if (v !== video) v.pause(); });
    video.play().catch(() => {});
  } else {
    video.pause();
  }
}

// ═══ Chat custom audio player (routes through global musicAudio so it survives navigation) ═══
function toggleChatAudio(playerDiv) {
  if (!playerDiv) return;
  const audioEl = playerDiv.querySelector('audio');
  if (!audioEl) return;
  const url = audioEl.src;
  const name = playerDiv.querySelector('.cap-name')?.textContent || 'Аудио';

  if (_chatAudioUrl !== url) {
    // New track — switch musicAudio to this file
    _chatAudioPlayerDiv = playerDiv;
    _chatAudioUrl = url;
    musicIdx = -1; // not a music-library track
    currentTrackId = null;
    musicAudio.src = url;
    musicAudio.load();
    musicAudio.play().catch(() => {});
    // Show music bar
    $('music-bar').style.display = '';
    $('music-bar-title').textContent = name;
    $('music-bar-artist').innerHTML = '<span style="opacity:.55;font-size:11px">Аудио из чата</span>';
    $('music-bar-cover-wrap').innerHTML = ICONS.music;
    $('m-icon-play').style.display = 'none';
    $('m-icon-pause').style.display = '';
    // Set duration once metadata loaded
    musicAudio.addEventListener('loadedmetadata', function onMeta() {
      const durEl = _chatAudioPlayerDiv?.querySelector('.cap-dur');
      if (durEl) durEl.textContent = fmtDur(musicAudio.duration);
      musicAudio.removeEventListener('loadedmetadata', onMeta);
    });
  } else {
    // Same track — toggle play/pause
    if (musicAudio.paused) {
      musicAudio.play().catch(() => {});
      $('m-icon-play').style.display = 'none';
      $('m-icon-pause').style.display = '';
    } else {
      musicAudio.pause();
      $('m-icon-play').style.display = '';
      $('m-icon-pause').style.display = 'none';
    }
  }
  _updateCapUI();
}

// Internal helpers — called from musicAudio event listeners
function _updateCapUI() {
  const playerDiv = _chatAudioPlayerDiv;
  if (!playerDiv) return;
  const playIcon = playerDiv.querySelector('.cap-play-icon');
  const pauseIcon = playerDiv.querySelector('.cap-pause-icon');
  if (playIcon) playIcon.style.display = musicAudio.paused ? '' : 'none';
  if (pauseIcon) pauseIcon.style.display = musicAudio.paused ? 'none' : '';
}

function _updateCapProgress() {
  const playerDiv = _chatAudioPlayerDiv;
  if (!playerDiv || !musicAudio.duration) return;
  const fill = playerDiv.querySelector('.cap-progress-fill');
  const curEl = playerDiv.querySelector('.cap-cur');
  const durEl = playerDiv.querySelector('.cap-dur');
  const pct = (musicAudio.currentTime / musicAudio.duration) * 100;
  if (fill) fill.style.width = pct + '%';
  if (curEl) curEl.textContent = fmtDur(musicAudio.currentTime);
  if (durEl && !durEl.textContent) durEl.textContent = fmtDur(musicAudio.duration);
}

function seekChatAudio(playerDiv, event) {
  if (!playerDiv || _chatAudioUrl !== playerDiv.querySelector('audio')?.src) return;
  const bar = playerDiv.querySelector('.cap-progress-bar');
  if (!bar || !musicAudio.duration) return;
  const rect = bar.getBoundingClientRect();
  const pct = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  musicAudio.currentTime = pct * musicAudio.duration;
}

// Stub kept for backward compatibility (not used anymore)
function updateCapUI() {}
function updateCapProgress() {}

// After re-entering a chat, restore play/pause state on the chat audio player if it's still playing
function _restoreChatAudioUI() {
  if (!_chatAudioUrl || musicAudio.paused) return;
  // Find the player div whose hidden <audio> src matches
  document.querySelectorAll('.chat-audio-player').forEach(playerDiv => {
    const audioEl = playerDiv.querySelector('audio');
    if (audioEl && audioEl.src === _chatAudioUrl) {
      _chatAudioPlayerDiv = playerDiv;
      _updateCapUI();
      _updateCapProgress();
    }
  });
}

function appendMessageToView(msg) {
  const container = $('chat-messages');
  if (!container) return;
  const allSeps = container.querySelectorAll('.chat-date-separator');
  const lastSep = allSeps.length ? allSeps[allSeps.length - 1] : null;
  const msgDate = fmtChatDate(msg.created_at);
  const lastDate = lastSep ? lastSep.textContent.trim() : '';
  if (msgDate && msgDate !== lastDate) {
    container.insertAdjacentHTML('beforeend', `<div class="chat-date-separator">${msgDate}</div>`);
  }
  container.insertAdjacentHTML('beforeend', renderMessage(msg));
}

function scrollChatToBottom() {
  const container = $('chat-messages');
  if (container) setTimeout(() => container.scrollTop = container.scrollHeight, 50);
}

// ─── Floating "you are here" date pill while scrolling through history ───
// Sticks near the top of the message list, shows the date of whichever
// day-group is currently scrolled to, and fades out shortly after scrolling
// stops — same idea as WhatsApp/Telegram's sticky date header.
//
// `#chat-main` is a stable, persistent element, but `openChat()` replaces its
// *contents* (including `#chat-messages` and the header) wholesale every time
// a conversation is opened — so the pill, and the scroll listener that drives
// it, must be rebuilt from scratch on every call here, not just the first.
// The one truly global listener (window resize) is tracked and swapped out
// each time so it doesn't pile up across conversations.
let _chatDateFloatHideTimer = null;
let _chatDateFloatResizeHandler = null;
function initChatDateFloat() {
  const container = $('chat-messages');
  const main = document.querySelector('.chat-main');
  if (!container || !main) return;

  const floatEl = document.createElement('div');
  floatEl.className = 'chat-date-float';
  floatEl.id = 'chat-date-float';
  main.appendChild(floatEl);

  // Sit just below the conversation header, whatever height it ends up being
  // (avatar/name wrap, safe-area padding on mobile, etc).
  const positionFloat = () => {
    const header = main.querySelector('.chat-main-header');
    floatEl.style.top = (header ? header.offsetHeight : 0) + 8 + 'px';
  };
  positionFloat();
  if (_chatDateFloatResizeHandler) window.removeEventListener('resize', _chatDateFloatResizeHandler);
  _chatDateFloatResizeHandler = positionFloat;
  window.addEventListener('resize', _chatDateFloatResizeHandler);

  let rafPending = false;
  container.addEventListener('scroll', () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      const seps = container.querySelectorAll('.chat-date-separator');
      if (!seps.length) return;
      const contTop = container.getBoundingClientRect().top;
      let active = null;
      seps.forEach(sep => {
        const sepTop = sep.getBoundingClientRect().top - contTop + container.scrollTop;
        if (sepTop <= container.scrollTop + 50) active = sep;
      });
      if (!active) return;
      floatEl.textContent = active.textContent;
      floatEl.classList.add('show');
      clearTimeout(_chatDateFloatHideTimer);
      _chatDateFloatHideTimer = setTimeout(() => floatEl.classList.remove('show'), 1200);
    });
  });
}

function scrollToMessage(msgId) {
  const el = document.querySelector(`.chat-msg[data-msg-id="${msgId}"]`);
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('msg-highlight');
    setTimeout(() => el.classList.remove('msg-highlight'), 1500);
  }
}

let chatPendingAttachments = [];

// Upload a single file via XHR with live progress (0..1 callback)
function _uploadFileXHR(file, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append('file', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/chats/upload');
    const tok = localStorage.getItem('mp_token');
    if (tok) xhr.setRequestHeader('Authorization', 'Bearer ' + tok);
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)); }
        catch { reject(new Error('Неверный ответ сервера')); }
      } else {
        try { reject(new Error(JSON.parse(xhr.responseText).detail || 'Ошибка загрузки')); }
        catch { reject(new Error('Ошибка загрузки ' + xhr.status)); }
      }
    };
    xhr.onerror = () => reject(new Error('Сетевая ошибка'));
    xhr.send(fd);
  });
}

// Update the circular SVG progress on a pending message bubble
function _updateMsgProgress(tempId, pct) {
  const overlay = document.getElementById('msg-progress-' + tempId);
  if (!overlay) return;
  const C = 125.66;
  const fill = overlay.querySelector('.ring-fill');
  const txt = overlay.querySelector('text');
  if (fill) fill.setAttribute('stroke-dashoffset', (C * (1 - pct / 100)).toFixed(2));
  if (txt) txt.textContent = pct + '%';
}

// Replace pending temp message element with the real one
function _replaceTempMsg(tempId, realMsg) {
  const el = document.querySelector(`.chat-msg[data-msg-id="${tempId}"]`);
  if (!el) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = renderMessage(realMsg);
  const newEl = wrap.firstElementChild;
  if (newEl) el.replaceWith(newEl);
}

function _removeTempMsg(tempId) {
  document.querySelector(`.chat-msg[data-msg-id="${tempId}"]`)?.remove();
}

async function sendMessage() {
  const input = $('chat-input');
  if (!input || !currentChatId) return;
  const text = input.value.trim();
  if (!text && !chatPendingAttachments.length) return;
  input.value = '';
  chatInputResize(input);

  const attachments = chatPendingAttachments.length ? [...chatPendingAttachments] : undefined;
  chatPendingAttachments = [];
  const preview = $('chat-attach-preview');
  if (preview) { preview.innerHTML = ''; preview.style.display = 'none'; }

  const hasLocalFiles = attachments && attachments.some(a => a.localFile);

  if (hasLocalFiles) {
    // ── VK-style optimistic send ──
    const tempId = 'tmp-' + Date.now();
    const tempMsg = {
      id: tempId,
      sender_id: currentUser.id,
      sender_name: currentUser.display_name || currentUser.username,
      text,
      created_at: new Date().toISOString(),
      read_by: [currentUser.id],
      attachments: attachments.map(a => ({ type: a.type || 'image', url: a.url, name: a.name })),
      _pending: true,
    };
    chatMessages.push(tempMsg);
    appendMessageToView(tempMsg);
    scrollChatToBottom();

    // Upload files sequentially, tracking overall progress
    const localAtts = attachments.filter(a => a.localFile);
    const totalFiles = localAtts.length;
    let doneFiles = 0;
    const uploadedAtts = [];

    for (const att of attachments) {
      if (!att.localFile) { uploadedAtts.push(att); continue; }
      try {
        const result = await _uploadFileXHR(att.localFile, pct => {
          const overall = Math.round((doneFiles + pct) / totalFiles * 100);
          _updateMsgProgress(tempId, overall);
        });
        uploadedAtts.push(result);
        doneFiles++;
        _updateMsgProgress(tempId, Math.round(doneFiles / totalFiles * 100));
      } catch (e) {
        toast('Ошибка загрузки: ' + e.message, 'error');
        _removeTempMsg(tempId);
        chatMessages = chatMessages.filter(m => m.id !== tempId);
        input.focus();
        return;
      }
    }

    // All uploaded — send actual API message
    try {
      const body = {};
      if (text) body.text = text;
      body.attachments = uploadedAtts;
      if (chatReplyTo) { body.reply_to = { id: chatReplyTo.id, text: (chatReplyTo.text || '').substring(0, 80), sender_name: chatReplyTo.sender_name || '' }; }
      cancelReply();
      const res = await api('POST', `/chats/${currentChatId}/messages`, body);
      recentSentMsgIds.add(res.id);
      _replaceTempMsg(tempId, res);
      chatMessages = chatMessages.filter(m => m.id !== tempId);
      if (!chatMessages.some(m => m.id === res.id)) chatMessages.push(res);
      const chat = chatList.find(c => c.id === currentChatId);
      if (chat) {
        chat.last_message = { text: text || '📎 Вложение', sender_id: currentUser.id, created_at: res.created_at };
        renderChatList();
      }
    } catch (e) {
      toast(e.message, 'error');
      _removeTempMsg(tempId);
      chatMessages = chatMessages.filter(m => m.id !== tempId);
    }
  } else {
    // ── Regular send (no local files) ──
    try {
      const body = {};
      if (text) body.text = text;
      if (attachments) body.attachments = attachments;
      if (chatReplyTo) { body.reply_to = { id: chatReplyTo.id, text: (chatReplyTo.text || '').substring(0, 80), sender_name: chatReplyTo.sender_name || '' }; }
      cancelReply();
      const res = await api('POST', `/chats/${currentChatId}/messages`, body);
      recentSentMsgIds.add(res.id);
      if (!chatMessages.some(m => m.id === res.id)) {
        chatMessages.push(res);
        appendMessageToView(res);
        scrollChatToBottom();
      }
      const chat = chatList.find(c => c.id === currentChatId);
      if (chat) {
        chat.last_message = { text: text || (attachments ? '📎 Вложение' : ''), sender_id: currentUser.id, created_at: res.created_at };
        renderChatList();
      }
    } catch (e) { toast(e.message, 'error'); }
  }
  input.focus();
}

function showChatAttachMenu() {
  // Show a small menu: upload file or pick from library
  let menu = document.getElementById('chat-attach-menu');
  if (menu) { menu.remove(); return; }
  menu = document.createElement('div');
  menu.id = 'chat-attach-menu';
  menu.className = 'chat-attach-menu';
  menu.innerHTML = `
    <div class="chat-attach-option" onclick="showPhotoPicker(); this.parentElement.remove()">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
      Фото
    </div>
    <div class="chat-attach-option" onclick="document.getElementById('chat-file-input').click(); this.parentElement.remove()">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
      Файл
    </div>
    <div class="chat-attach-option" onclick="showMediaPicker(); this.parentElement.remove()">
      ${ICONS.music}
      Из медиатеки
    </div>
  `;
  const inputArea = document.querySelector('.chat-input-area');
  if (inputArea) inputArea.parentElement.insertBefore(menu, inputArea);
  setTimeout(() => document.addEventListener('click', function closeMenu(e) {
    if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('click', closeMenu); }
  }), 10);
}

async function handleChatFileUpload(input) {
  for (const file of input.files) {
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await api('POST', '/chats/upload', fd, true);
      chatPendingAttachments.push(res);
      renderAttachPreview();
    } catch (e) { toast('Ошибка загрузки: ' + e.message, 'error'); }
  }
  input.value = '';
}

// ─── Photo picker (gallery-style) ────────────────────────────────────────────
const _pp = { files: [], selected: new Set() };
const MAX_PHOTOS = 10;

function showPhotoPicker() {
  // Open system file picker immediately — no extra "Add photo" button
  let fi = document.getElementById('pp-file-input-global');
  if (!fi) {
    fi = document.createElement('input');
    fi.type = 'file';
    fi.id = 'pp-file-input-global';
    fi.accept = 'image/*';
    fi.multiple = true;
    fi.style.display = 'none';
    fi.addEventListener('change', () => { _ppOpenWithFiles(fi.files); fi.value = ''; });
    document.body.appendChild(fi);
  }
  _pp.files = []; _pp.selected = new Set();
  fi.click();
}

function _ppOpenWithFiles(fileList) {
  const newFiles = Array.from(fileList).filter(f => f.type.startsWith('image/'));
  if (!newFiles.length) return;
  for (const f of newFiles) {
    if (_pp.files.length >= MAX_PHOTOS) break;
    if (_pp.files.some(x => x.name === f.name && x.size === f.size)) continue;
    _pp.selected.add(_pp.files.length); // auto-select all newly added
    _pp.files.push(f);
  }
  _ppShowModal();
}

function _ppShowModal() {
  let modal = document.getElementById('photo-picker-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'photo-picker-modal';
    modal.className = 'photo-picker-modal';
    modal.addEventListener('click', e => { if (e.target === modal) _ppClose(); });
    document.body.appendChild(modal);
  }
  const canAddMore = _pp.files.length < MAX_PHOTOS;
  modal.innerHTML = `
    <div class="photo-picker-sheet">
      <div class="photo-picker-header">
        <button class="compose-close-btn" onclick="_ppClose()">&times;</button>
        <div class="photo-picker-title">Фотографии</div>
        ${canAddMore ? `
          <input type="file" id="pp-file-input-more" accept="image/*" multiple style="display:none"
            onchange="_ppAddMore(this.files)">
          <button style="background:none;border:none;color:var(--accent);cursor:pointer;font-size:13px;padding:4px 8px;border-radius:6px"
            onclick="document.getElementById('pp-file-input-more').click()">Ещё</button>
        ` : ''}
      </div>
      <div class="photo-picker-grid" id="pp-grid"></div>
      <div class="photo-picker-footer">
        <div class="photo-picker-sel-info" id="pp-sel-info"></div>
        <button class="photo-picker-send-btn" id="pp-send-btn" onclick="_ppAttach()">Готово</button>
      </div>
    </div>
  `;
  modal.classList.add('show');
  _ppRenderGrid();
}

function _ppAddMore(fileList) {
  const newFiles = Array.from(fileList).filter(f => f.type.startsWith('image/'));
  for (const f of newFiles) {
    if (_pp.files.length >= MAX_PHOTOS) break;
    if (_pp.files.some(x => x.name === f.name && x.size === f.size)) continue;
    _pp.selected.add(_pp.files.length);
    _pp.files.push(f);
  }
  document.getElementById('pp-file-input-more') && (document.getElementById('pp-file-input-more').value = '');
  _ppShowModal();
}

function _ppClose() {
  const modal = document.getElementById('photo-picker-modal');
  if (modal) modal.classList.remove('show');
  _pp.files = []; _pp.selected = new Set();
}

function _ppRenderGrid() {
  const grid = document.getElementById('pp-grid');
  if (!grid) return;
  grid.innerHTML = _pp.files.map((f, i) => {
    const url = URL.createObjectURL(f);
    const sel = _pp.selected.has(i);
    const selOrder = sel ? ([..._pp.selected].indexOf(i) + 1) : '';
    return `
      <div class="photo-picker-cell${sel ? ' selected' : ''}" data-idx="${i}"
        onclick="_ppToggle(${i})" ondblclick="_ppPreview(${i})">
        <img src="${url}" alt="" loading="lazy">
        <div class="pp-check">${sel ? selOrder : ''}</div>
      </div>`;
  }).join('');
  _ppUpdateFooter();
}

function _ppToggle(idx) {
  if (_pp.selected.has(idx)) {
    _pp.selected.delete(idx);
  } else {
    if (_pp.selected.size >= MAX_PHOTOS) { toast(`Максимум ${MAX_PHOTOS} фото`, 'error'); return; }
    _pp.selected.add(idx);
  }
  _ppRenderGrid();
}

function _ppPreview(idx) {
  const urls = _pp.files.map(f => URL.createObjectURL(f));
  openLightbox(urls[idx], urls);
}

function _ppUpdateFooter() {
  const n = _pp.selected.size;
  const info = document.getElementById('pp-sel-info');
  const btn = document.getElementById('pp-send-btn');
  if (info) info.textContent = n ? `Выбрано: ${n} из ${MAX_PHOTOS}` : 'Ничего не выбрано';
  if (btn) { btn.disabled = n === 0; btn.textContent = n ? `Готово (${n})` : 'Готово'; }
}

function _ppAttach() {
  if (!_pp.selected.size) return;
  // NO upload yet — just add local previews to pending attachments
  const filesToAttach = [..._pp.selected].map(idx => _pp.files[idx]);
  const modal = document.getElementById('photo-picker-modal');
  if (modal) modal.classList.remove('show');
  for (const file of filesToAttach) {
    chatPendingAttachments.push({
      type: 'image',
      url: URL.createObjectURL(file),
      localFile: file,
      name: file.name,
    });
  }
  renderAttachPreview();
  _pp.files = []; _pp.selected = new Set();
}

function renderAttachPreview() {
  const el = $('chat-attach-preview');
  if (!el) return;
  if (!chatPendingAttachments.length) { el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = 'flex';
  el.innerHTML = chatPendingAttachments.map((a, i) => `
    <div class="chat-attach-chip">
      ${a.type === 'image' ? `<img src="${a.url}" alt="">` : `<span>${esc(a.name || 'Файл')}</span>`}
      <button onclick="chatPendingAttachments.splice(${i},1); renderAttachPreview()">&times;</button>
    </div>
  `).join('');
}

async function showMediaPicker() {
  // Show modal to pick from existing media (videos/music)
  let modal = document.getElementById('media-picker-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'media-picker-modal';
    modal.className = 'new-chat-modal';
    document.body.appendChild(modal);
  }
  modal.innerHTML = `
    <div class="new-chat-modal-content">
      <button class="modal-close" onclick="this.closest('.new-chat-modal').classList.remove('show')">&times;</button>
      <h2>Выбрать из медиатеки</h2>
      <div class="music-sub-tabs" style="margin-bottom:12px">
        <button class="music-sub-tab active" onclick="loadMediaPickerTab('music', this)">Музыка</button>
        <button class="music-sub-tab" onclick="loadMediaPickerTab('video', this)">Видео</button>
      </div>
      <div id="media-picker-list" class="media-picker-list"><div class="loader-wrap"><div class="loader"></div></div></div>
    </div>
  `;
  modal.classList.add('show');
  loadMediaPickerTab('music');
}

async function loadMediaPickerTab(type, btn) {
  if (btn) {
    btn.closest('.music-sub-tabs').querySelectorAll('.music-sub-tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }
  const list = document.getElementById('media-picker-list');
  if (!list) return;
  list.innerHTML = '<div class="loader-wrap"><div class="loader"></div></div>';
  try {
    if (type === 'music') {
      const res = await api('GET', '/music?limit=100');
      const tracks = res.tracks || [];
      list.innerHTML = tracks.length ? tracks.map(t => `
        <div class="user-search-item" onclick="pickMedia('audio','${t.url}','${esc(t.title)} - ${esc(t.artist || '')}')">
          <div class="chat-item-avatar" style="border-radius:6px">${t.cover ? `<img src="${t.cover}" alt="">` : ICONS.music}</div>
          <div>
            <div style="font-size:13px;font-weight:500">${esc(t.title)}</div>
            <div style="font-size:11px;color:var(--text3)">${esc(t.artist || '')}</div>
          </div>
        </div>
      `).join('') : '<p style="padding:12px;color:var(--text3)">Нет треков</p>';
    } else {
      const res = await api('GET', '/videos?limit=50');
      const videos = (res.videos || []).filter(v => v.status === 'ready');
      list.innerHTML = videos.length ? videos.map(v => `
        <div class="user-search-item" onclick="pickMedia('video','/stream/${v.id}/master.m3u8','${esc(v.title)}')">
          <div class="chat-item-avatar" style="border-radius:6px;width:60px">${v.thumbnail ? `<img src="${v.thumbnail}" alt="" style="object-fit:cover">` : ''}</div>
          <div>
            <div style="font-size:13px;font-weight:500">${esc(v.title)}</div>
          </div>
        </div>
      `).join('') : '<p style="padding:12px;color:var(--text3)">Нет видео</p>';
    }
  } catch { list.innerHTML = '<p style="padding:12px;color:var(--text3)">Ошибка загрузки</p>'; }
}

function pickMedia(type, url, name) {
  chatPendingAttachments.push({ type, url, name });
  renderAttachPreview();
  const modal = document.getElementById('media-picker-modal');
  if (modal) modal.classList.remove('show');
  toast('Вложение добавлено', 'success');
}

function chatInputKeydown(e) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
}

// Paste image from clipboard into chat
document.addEventListener('paste', async (e) => {
  if (!currentChatId) return;
  const items = Array.from(e.clipboardData?.items || []);
  const imageItems = items.filter(it => it.kind === 'file' && it.type.startsWith('image/'));
  if (!imageItems.length) return;
  e.preventDefault();
  for (const item of imageItems) {
    const file = item.getAsFile();
    if (!file) continue;
    const ext = file.type.split('/')[1] || 'png';
    const named = new File([file], `paste_${Date.now()}.${ext}`, { type: file.type });
    try {
      const fd = new FormData();
      fd.append('file', named);
      const res = await api('POST', '/chats/upload', fd, true);
      chatPendingAttachments.push(res);
      renderAttachPreview();
      toast('Изображение вставлено', 'success');
    } catch(err) { toast('Ошибка вставки: ' + err.message, 'error'); }
  }
});

function chatInputResize(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
  // Only show a scrollbar once the box is actually clamped at max-height —
  // otherwise a 1px sub-pixel overflow leaves a faint permanent scrollbar
  // sliver between the input and the send button.
  el.style.overflowY = el.scrollHeight > 120 ? 'auto' : 'hidden';
}

let lastTypingSent = 0;
function sendTyping() {
  if (!chatWs || !currentChatId || Date.now() - lastTypingSent < 2000) return;
  lastTypingSent = Date.now();
  chatWs.send(JSON.stringify({ type: 'typing', chat_id: currentChatId }));
}

async function markMessagesRead(chatId, msgIds) {
  try {
    await api('POST', `/chats/${chatId}/messages/read`, { message_ids: msgIds });
    totalUnread = Math.max(0, totalUnread - msgIds.length);
    updateUnreadBadge();
  } catch {}
}

// ═══ Chat header menu (three dots) ═══
function toggleChatMenu(chatId) {
  let menu = document.getElementById('chat-header-menu');
  if (menu) { menu.remove(); return; }
  menu = document.createElement('div');
  menu.id = 'chat-header-menu';
  menu.className = 'msg-context-menu';
  menu.style.cssText = 'position:absolute;top:50px;right:12px;z-index:50;';
  menu.innerHTML = `
    <div class="msg-ctx-option" onclick="showChatMediaPanel('${chatId}'); this.closest('.msg-context-menu').remove()">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
      Вложения
    </div>
    <div class="msg-ctx-option" onclick="showChatSearch(); this.closest('.msg-context-menu').remove()">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
      Поиск
    </div>
    <div class="msg-ctx-option" onclick="showChatWallpaperPicker('${chatId}'); this.closest('.msg-context-menu').remove()">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/></svg>
      Фон чата
    </div>
    <div class="msg-ctx-option danger" onclick="deleteChatDialog('${chatId}'); this.closest('.msg-context-menu').remove()">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
      Удалить диалог
    </div>
  `;
  const header = document.querySelector('.chat-main-header');
  if (header) { header.style.position = 'relative'; header.appendChild(menu); }
  requestAnimationFrame(() => menu.classList.add('show'));
  setTimeout(() => document.addEventListener('click', function close(e) {
    if (!menu.contains(e.target) && !e.target.closest('[onclick*="toggleChatMenu"]')) { menu.remove(); document.removeEventListener('click', close); }
  }), 10);
}

// Wallpaper preset index → stored as "preset:N" to avoid escaping issues
const WP_PRESETS = [
  { label: 'Нет',       value: '' },
  { label: '🌃 Ночь',   value: 'linear-gradient(135deg,#1a1a2e 0%,#16213e 50%,#0f3460 100%)' },
  { label: '🌅 Закат',  value: 'linear-gradient(135deg,#f093fb 0%,#f5576c 50%,#4facfe 100%)' },
  { label: '🌿 Лес',    value: 'linear-gradient(135deg,#134e5e 0%,#71b280 100%)' },
  { label: '🔮 Фиолет', value: 'linear-gradient(135deg,#667eea 0%,#764ba2 100%)' },
  { label: '🌊 Океан',  value: 'linear-gradient(135deg,#2980b9 0%,#6dd5fa 50%,#2c3e50 100%)' },
  { label: '🌙 Полночь',value: 'linear-gradient(135deg,#2c3e50 0%,#4ca1af 100%)' },
  { label: '🔥 Огонь',  value: 'linear-gradient(135deg,#f12711 0%,#f5af19 100%)' },
];

function showChatWallpaperPicker(chatId) {
  const current = localStorage.getItem(`chat_wallpaper_${chatId}`) || '';

  let modal = document.getElementById('chat-wp-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'chat-wp-modal';
    modal.className = 'new-chat-modal';
    document.body.appendChild(modal);
  }

  const presetsHtml = WP_PRESETS.map((p, i) => {
    const isActive = (i === 0 && !current) || current === p.value;
    const bg = p.value
      ? `background:${p.value};color:#fff;text-shadow:0 1px 3px rgba(0,0,0,.6)`
      : 'background:var(--bg3);color:var(--text2);border:2px dashed var(--border)';
    const ring = isActive ? 'box-shadow:0 0 0 3px var(--accent)' : '';
    return `<div class="wp-preset-cell" data-idx="${i}" style="aspect-ratio:1;border-radius:12px;cursor:pointer;display:flex;align-items:center;justify-content:center;font-size:12px;text-align:center;padding:4px;${bg};${ring}">${p.label}</div>`;
  }).join('');

  modal.innerHTML = `
    <div class="new-chat-modal-content" style="max-width:400px">
      <button class="modal-close" onclick="this.closest('.new-chat-modal').classList.remove('show')">&times;</button>
      <h2 style="margin-bottom:16px">Фон чата</h2>

      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:20px" id="wp-presets-grid">
        ${presetsHtml}
      </div>

      <div style="border-top:1px solid var(--border);padding-top:16px">
        <label style="display:block;margin-bottom:10px;font-size:13px;color:var(--text2);font-weight:500">Своё фото</label>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label class="btn-primary" style="cursor:pointer;display:inline-flex;align-items:center;gap:6px;padding:8px 14px;font-size:13px">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            Загрузить фото
            <input type="file" accept="image/*" style="display:none" id="wp-file-input">
          </label>
          <span style="font-size:12px;color:var(--text3)">или</span>
          <input type="url" id="wp-url-input" class="input" placeholder="https://..." style="flex:1;min-width:140px" value="${current.startsWith('url(') ? current.slice(4,-1) : ''}">
          <button class="btn-secondary" onclick="_applyWpUrl('${chatId}')" style="white-space:nowrap;padding:8px 14px;font-size:13px">Применить</button>
        </div>
        ${current.startsWith('url(') ? `<div style="margin-top:10px;border-radius:8px;overflow:hidden;max-height:80px"><img src="${current.slice(4,-1)}" style="width:100%;object-fit:cover;max-height:80px"></div>` : ''}
      </div>
    </div>
  `;
  modal.classList.add('show');

  // Attach preset click handlers after render (avoids inline escaping)
  modal.querySelector('#wp-presets-grid').addEventListener('click', e => {
    const cell = e.target.closest('.wp-preset-cell');
    if (!cell) return;
    const idx = parseInt(cell.dataset.idx);
    applyChatWallpaper(chatId, WP_PRESETS[idx].value);
    modal.classList.remove('show');
  });

  // File upload handler
  modal.querySelector('#wp-file-input').addEventListener('change', async e => {
    const file = e.target.files[0];
    if (!file) return;
    toast('Загружаю фото...', 'info');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await api('POST', '/chats/upload', fd, true);
      applyChatWallpaper(chatId, `url(${res.url})`);
      modal.classList.remove('show');
    } catch(err) { toast('Ошибка загрузки: ' + err.message, 'error'); }
  });
}

function _applyWpUrl(chatId) {
  const u = document.getElementById('wp-url-input')?.value.trim();
  if (!u) return;
  applyChatWallpaper(chatId, `url(${u})`);
  document.getElementById('chat-wp-modal')?.classList.remove('show');
}

function applyChatWallpaper(chatId, value) {
  if (value) {
    localStorage.setItem(`chat_wallpaper_${chatId}`, value);
  } else {
    localStorage.removeItem(`chat_wallpaper_${chatId}`);
  }
  const msgs = document.getElementById('chat-messages');
  if (msgs) {
    msgs.style.background = value || '';
    msgs.style.backgroundSize = 'cover';
    msgs.style.backgroundPosition = 'center';
    msgs.classList.toggle('has-wallpaper', !!value);
  }
}

function applySavedWallpaper(chatId) {
  const val = localStorage.getItem(`chat_wallpaper_${chatId}`);
  const msgs = document.getElementById('chat-messages');
  if (!msgs) return;
  if (val) {
    msgs.style.background = val;
    msgs.style.backgroundSize = 'cover';
    msgs.style.backgroundPosition = 'center';
    msgs.classList.add('has-wallpaper');
  } else {
    msgs.style.background = '';
    msgs.classList.remove('has-wallpaper');
  }
}

async function showChatMediaPanel(chatId) {
  // Show modal with all attachments from this chat
  let modal = document.getElementById('chat-media-modal');
  if (!modal) { modal = document.createElement('div'); modal.id = 'chat-media-modal'; modal.className = 'new-chat-modal'; document.body.appendChild(modal); }
  modal.innerHTML = `
    <div class="new-chat-modal-content" style="max-width:520px;max-height:85vh">
      <button class="modal-close" onclick="this.closest('.new-chat-modal').classList.remove('show')">&times;</button>
      <h2>Вложения</h2>
      <div class="music-sub-tabs" style="margin-bottom:12px">
        <button class="music-sub-tab active" onclick="loadChatMedia('${chatId}','photo',this)">Фото</button>
        <button class="music-sub-tab" onclick="loadChatMedia('${chatId}','video',this)">Видео</button>
        <button class="music-sub-tab" onclick="loadChatMedia('${chatId}','audio',this)">Аудио</button>
        <button class="music-sub-tab" onclick="loadChatMedia('${chatId}','file',this)">Файлы</button>
      </div>
      <div id="chat-media-list" style="max-height:60vh;overflow-y:auto"></div>
    </div>
  `;
  modal.classList.add('show');
  loadChatMedia(chatId, 'photo');
}

async function loadChatMedia(chatId, mediaType, btn) {
  if (btn) { btn.closest('.music-sub-tabs').querySelectorAll('.music-sub-tab').forEach(b => b.classList.remove('active')); btn.classList.add('active'); }
  const list = document.getElementById('chat-media-list');
  if (!list) return;
  list.innerHTML = '<div class="loader-wrap"><div class="loader"></div></div>';

  // Filter from chatMessages (already loaded) + fetch all if needed
  const all = chatMessages.filter(m => m.attachments?.length);
  let items = [];
  all.forEach(m => {
    (m.attachments || []).forEach(a => {
      const ext = (a.url || '').split('.').pop().toLowerCase().split('?')[0];
      const imgExts = ['jpg','jpeg','png','gif','webp','bmp','svg'];
      const vidExts = ['mp4','webm','mov','avi','mkv'];
      const audExts = ['mp3','ogg','wav','flac','m4a','aac'];
      let t = a.type || 'file';
      if (imgExts.includes(ext)) t = 'image';
      else if (vidExts.includes(ext)) t = 'video';
      else if (audExts.includes(ext)) t = 'audio';
      const mapped = t === 'image' ? 'photo' : t;
      if (mapped === mediaType) items.push({ ...a, type: t, msgId: m.id, created_at: m.created_at });
    });
  });

  if (!items.length) { list.innerHTML = '<p style="padding:16px;color:var(--text3);text-align:center">Нет вложений</p>'; return; }

  if (mediaType === 'photo') {
    list.innerHTML = `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:4px">${items.map(a => `
      <div style="position:relative;aspect-ratio:1;overflow:hidden;border-radius:6px;cursor:pointer" onclick="openLightbox('${esc(a.url)}')">
        <img src="${a.url}" style="width:100%;height:100%;object-fit:cover">
        <a href="${a.url}" download="${esc(a.name||'image')}" class="media-dl-btn" onclick="event.stopPropagation()" title="Скачать">⬇</a>
      </div>`).join('')}</div>`;
  } else if (mediaType === 'video') {
    list.innerHTML = items.map(a => `
      <div style="margin-bottom:8px;position:relative">
        <video src="${a.url}" controls preload="metadata" style="width:100%;border-radius:8px"></video>
        <a href="${a.url}" download class="media-dl-btn" title="Скачать">⬇</a>
      </div>`).join('');
  } else if (mediaType === 'audio') {
    list.innerHTML = items.map(a => `
      <div style="margin-bottom:8px;display:flex;align-items:center;gap:8px;padding:8px;background:var(--bg3);border-radius:8px">
        <div style="flex:1;min-width:0"><div style="font-size:13px;margin-bottom:4px">${esc(a.name || 'Аудио')}</div><audio src="${a.url}" controls preload="metadata" style="width:100%;height:28px"></audio></div>
        <a href="${a.url}" download="${esc(a.name || 'audio')}" class="media-dl-btn-inline" title="Скачать">⬇</a>
      </div>`).join('');
  } else {
    list.innerHTML = items.map(a => `
      <div style="display:flex;align-items:center;gap:10px;padding:10px;border-bottom:1px solid var(--border)">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="var(--accent2)" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
        <div style="flex:1;min-width:0"><div style="font-size:13px">${esc(a.name || 'Файл')}</div>${a.size ? `<div style="font-size:11px;color:var(--text3)">${formatFileSize(a.size)}</div>` : ''}</div>
        <a href="${a.url}" download="${esc(a.name || 'file')}" class="media-dl-btn-inline" title="Скачать">⬇</a>
      </div>`).join('');
  }
}

function showChatSearch() {
  const header = document.querySelector('.chat-main-header');
  if (!header) return;
  let bar = document.getElementById('chat-search-bar');
  if (bar) { bar.remove(); return; }
  bar = document.createElement('div');
  bar.id = 'chat-search-bar';
  bar.style.cssText = 'padding:8px 12px;border-bottom:1px solid var(--border);background:var(--bg2);display:flex;gap:8px;align-items:center';
  bar.innerHTML = `
    <input type="text" placeholder="Поиск сообщений..." style="flex:1;padding:6px 12px;background:var(--bg);border:1px solid var(--border);border-radius:16px;color:var(--text);font-size:13px;outline:none" oninput="filterChatMessages(this.value)" autofocus>
    <button class="ctrl-btn" onclick="this.parentElement.remove();renderFilteredMessages(null)" style="font-size:16px">&times;</button>
  `;
  header.after(bar);
  bar.querySelector('input').focus();
}

function filterChatMessages(query) {
  const q = query.toLowerCase().trim();
  if (!q) { renderFilteredMessages(null); return; }
  const found = chatMessages.filter(m => (m.text || '').toLowerCase().includes(q));
  renderFilteredMessages(found, q);
}

function renderFilteredMessages(found, query) {
  const container = $('chat-messages');
  if (!container) return;
  if (!found) {
    // Restore full view
    container.innerHTML = '';
    let lastDate = '';
    chatMessages.forEach(msg => {
      const msgDate = fmtChatDate(msg.created_at);
      if (msgDate !== lastDate) { lastDate = msgDate; container.innerHTML += `<div class="chat-date-separator">${msgDate}</div>`; }
      container.innerHTML += renderMessage(msg);
    });
    scrollChatToBottom();
    return;
  }
  container.innerHTML = found.length ? found.map(msg => renderMessage(msg)).join('') : '<p style="text-align:center;color:var(--text3);padding:20px">Ничего не найдено</p>';
}

async function deleteChatDialog(chatId) {
  if (!confirm('Удалить весь диалог?')) return;
  try {
    await api('DELETE', `/chats/${chatId}`);
    closeChatView();
    loadChats();
    toast('Диалог удалён', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

// ═══ Message context menu (long press / right click) ═══
let chatReplyTo = null;
let longPressTimer = null;

function initMsgContextMenu() {
  const container = $('chat-messages');
  if (!container) return;

  container.addEventListener('contextmenu', e => {
    const msgEl = e.target.closest('.chat-msg');
    if (msgEl) { e.preventDefault(); showMsgContextMenu(msgEl, e.clientX, e.clientY); }
  });

  container.addEventListener('touchstart', e => {
    const msgEl = e.target.closest('.chat-msg');
    if (!msgEl) return;
    // Show quick reply button on first tap
    document.querySelectorAll('.chat-msg.touch-show').forEach(m => { if (m !== msgEl) m.classList.remove('touch-show'); });
    msgEl.classList.add('touch-show');
    longPressTimer = setTimeout(() => {
      const t = e.touches[0];
      showMsgContextMenu(msgEl, t.clientX, t.clientY);
      longPressTimer = null;
    }, 500);
  }, { passive: true });

  container.addEventListener('touchend', () => { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; } });
  container.addEventListener('touchmove', () => { if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; } });
}

function showMsgContextMenu(msgEl, x, y) {
  closeMsgContextMenu();
  const msgId = msgEl.dataset.msgId;
  const msg = chatMessages.find(m => m.id === msgId);
  if (!msg) return;

  const isMine = msg.sender_id === currentUser?.id;
  const firstAttachment = msg.attachments && msg.attachments[0];

  // Backdrop
  const backdrop = document.createElement('div');
  backdrop.className = 'msg-ctx-backdrop';
  backdrop.id = 'msg-ctx-backdrop';
  backdrop.onclick = closeMsgContextMenu;
  document.body.appendChild(backdrop);

  // Menu card
  const menu = document.createElement('div');
  menu.className = 'msg-context-menu';
  menu.id = 'msg-ctx-menu';

  const SVG = {
    reply:  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 00-4-4H4"/></svg>`,
    edit:   `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`,
    copy:   `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>`,
    dl:     `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
    trash:  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>`,
  };

  const items = [
    { icon: SVG.reply, label: 'Ответить', onclick: `replyToMessage('${msgId}')` },
    ...(isMine && msg.text ? [{ icon: SVG.edit, label: 'Редактировать', onclick: `editMessage('${msgId}')` }] : []),
    ...(msg.text ? [{ icon: SVG.copy, label: 'Копировать текст', onclick: `copyMessageText('${msgId}')` }] : []),
    ...(firstAttachment ? [{ icon: SVG.dl, label: 'Скачать', onclick: `closeMsgContextMenu(); window.open('${esc(firstAttachment.url)}', '_blank')` }] : []),
    { icon: SVG.trash, label: 'Удалить у себя', onclick: `deleteMessageForMe('${msgId}')`, danger: true },
    ...(isMine ? [{ icon: SVG.trash, label: 'Удалить для всех', onclick: `deleteMessage('${msgId}')`, danger: true }] : []),
  ];

  menu.innerHTML = items.map(it =>
    `<div class="msg-ctx-option${it.danger ? ' danger' : ''}" onclick="${it.onclick}; closeMsgContextMenu()">
      ${it.icon}${it.label}
    </div>`
  ).join('');

  document.body.appendChild(menu);
  requestAnimationFrame(() => menu.classList.add('show'));
}

function closeMsgContextMenu() {
  document.getElementById('msg-ctx-backdrop')?.remove();
  document.getElementById('msg-ctx-menu')?.remove();
}

function replyToMessage(msgId) {
  closeMsgContextMenu();
  const msg = chatMessages.find(m => m.id === msgId);
  if (!msg) return;
  chatReplyTo = msg;
  const preview = $('chat-reply-preview');
  if (!preview) {
    const inputArea = document.querySelector('.chat-input-area');
    if (inputArea) {
      const rp = document.createElement('div');
      rp.id = 'chat-reply-preview';
      rp.className = 'chat-reply-preview';
      inputArea.parentElement.insertBefore(rp, inputArea);
    }
  }
  const rp = $('chat-reply-preview');
  if (rp) {
    const senderName = msg.sender_id === currentUser?.id ? 'Вы' : (msg.sender_name || '');
    rp.innerHTML = `
      <div class="reply-bar">
        <div class="reply-info">
          <span class="reply-name">${esc(senderName)}</span>
          <span class="reply-text">${esc((msg.text || '').substring(0, 80))}</span>
        </div>
        <button onclick="cancelReply()">&times;</button>
      </div>
    `;
    rp.style.display = 'block';
  }
  $('chat-input')?.focus();
}

function cancelReply() {
  chatReplyTo = null;
  const rp = $('chat-reply-preview');
  if (rp) { rp.style.display = 'none'; rp.innerHTML = ''; }
}

function copyMessageText(msgId) {
  closeMsgContextMenu();
  const msg = chatMessages.find(m => m.id === msgId);
  if (msg?.text) {
    navigator.clipboard.writeText(msg.text).then(() => toast('Скопировано', 'success')).catch(() => {});
  }
}

function editMessage(msgId) {
  closeMsgContextMenu();
  const msg = chatMessages.find(m => m.id === msgId);
  if (!msg) return;

  const msgEl = document.querySelector(`.chat-msg[data-msg-id="${msgId}"]`);
  if (!msgEl) return;

  const textEl = msgEl.querySelector('.chat-msg-text');
  const originalText = msg.text || '';

  // Build inline edit form replacing the text element
  const editHtml = `<div class="msg-edit-wrap" id="msg-edit-${msgId}">
    <textarea class="msg-edit-input" id="msg-edit-ta-${msgId}" rows="2">${esc(originalText)}</textarea>
    <div class="msg-edit-actions">
      <button class="msg-edit-cancel" onclick="cancelEditMessage('${msgId}', ${JSON.stringify(originalText)})">Отмена</button>
      <button class="msg-edit-save" onclick="saveEditMessage('${msgId}')">Сохранить</button>
    </div>
  </div>`;

  if (textEl) {
    textEl.outerHTML = editHtml;
  } else {
    const timeEl = msgEl.querySelector('.chat-msg-time');
    if (timeEl) timeEl.insertAdjacentHTML('beforebegin', editHtml);
  }

  const ta = document.getElementById(`msg-edit-ta-${msgId}`);
  if (ta) {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveEditMessage(msgId); }
      if (e.key === 'Escape') cancelEditMessage(msgId, originalText);
    });
  }
}

function cancelEditMessage(msgId, originalText) {
  const wrap = document.getElementById(`msg-edit-${msgId}`);
  if (!wrap) return;
  wrap.outerHTML = `<div class="chat-msg-text">${esc(originalText)}</div>`;
}

async function saveEditMessage(msgId) {
  const ta = document.getElementById(`msg-edit-ta-${msgId}`);
  if (!ta) return;
  const newText = ta.value.trim();
  if (!newText) { toast('Текст не может быть пустым', 'error'); return; }
  const msg = chatMessages.find(m => m.id === msgId);
  if (!msg) return;
  try {
    await api('PATCH', `/chats/${currentChatId}/messages/${msgId}`, { text: newText });
    // WS event will update the DOM; also update local state
    msg.text = newText;
    msg.is_edited = true;
    cancelEditMessage(msgId, newText);
    // Refresh edited badge if not yet added
    const msgEl = document.querySelector(`.chat-msg[data-msg-id="${msgId}"]`);
    const timeEl = msgEl?.querySelector('.chat-msg-time');
    if (timeEl && !timeEl.querySelector('.msg-edited-badge')) {
      timeEl.insertAdjacentHTML('afterbegin', '<span class="msg-edited-badge" title="Изменено">изм. </span>');
    }
  } catch(e) { toast(e.message || 'Ошибка', 'error'); }
}

function deleteMessageForMe(msgId) {
  // Local hide — only removes from this session's view, no server call
  closeMsgContextMenu();
  if (!confirm('Удалить сообщение у себя? Собеседник всё ещё будет его видеть.')) return;
  document.querySelector(`.chat-msg[data-msg-id="${msgId}"]`)?.remove();
  chatMessages = chatMessages.filter(m => m.id !== msgId);
}

async function deleteMessage(msgId) {
  closeMsgContextMenu();
  if (!confirm('Удалить сообщение для всех? Это действие нельзя отменить.')) return;
  if (!currentChatId) return;
  try {
    await api('DELETE', `/chats/${currentChatId}/messages/${msgId}`);
    // Remove from view
    document.querySelector(`.chat-msg[data-msg-id="${msgId}"]`)?.remove();
    chatMessages = chatMessages.filter(m => m.id !== msgId);
  } catch (e) { toast(e.message || 'Ошибка', 'error'); }
}

// ═══ New chat modal ═══
// ─── Compose (new chat) panel ────────────────────────────────────────────────
let allUsersCache = [];
let newChatSelectedUsers = [];
let _composePanelMode = 'dm'; // 'dm' | 'group'

function _getComposeModal() {
  let m = document.getElementById('new-chat-modal');
  if (!m) {
    m = document.createElement('div');
    m.id = 'new-chat-modal';
    m.className = 'new-chat-modal';
    m.addEventListener('click', e => { if (e.target === m) closeNewChatModal(); });
    document.body.appendChild(m);
  }
  return m;
}

async function showNewChatModal() {
  _composePanelMode = 'dm';
  newChatSelectedUsers = [];
  const modal = _getComposeModal();
  _renderComposePanel(modal);
  modal.classList.add('show');
  await _loadComposeUsers();
}

function _renderComposePanel(modal) {
  const isGroup = _composePanelMode === 'group';
  modal.innerHTML = `
    <div class="compose-panel-content">
      <div class="compose-panel-header">
        ${isGroup
          ? `<button class="compose-back-btn" onclick="_switchComposeToDM()">&#8592;</button>`
          : `<button class="compose-close-btn" onclick="closeNewChatModal()">&times;</button>`}
        <div class="compose-panel-title">${isGroup ? 'Новая беседа' : 'Новое сообщение'}</div>
        ${isGroup ? `<button class="compose-close-btn" onclick="closeNewChatModal()">&times;</button>` : ''}
      </div>

      ${isGroup ? `
        <div class="compose-group-name-wrap">
          <input type="text" class="compose-group-name-input" id="compose-group-name"
            placeholder="Название беседы..." autocomplete="off">
        </div>
      ` : `
        <div class="compose-group-card" onclick="_switchComposeToGroup()">
          <div class="compose-group-icon">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
              <circle cx="9" cy="7" r="4"/>
              <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
              <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
            </svg>
          </div>
          <div class="compose-group-text">
            <div class="compose-group-label">Создать групповой чат</div>
            <div class="compose-group-sub">Выберите участников и название</div>
          </div>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color:var(--text3)"><polyline points="9 18 15 12 9 6"/></svg>
        </div>
      `}

      <div class="compose-search">
        <input type="text" id="compose-search-input" placeholder="Поиск по имени или логину..."
          oninput="_composeFilter(this.value)" autocomplete="off">
      </div>

      <div class="compose-user-list" id="compose-user-list">
        <div class="loader-wrap"><div class="loader"></div></div>
      </div>

      ${isGroup ? `
        <div class="compose-bottom-bar" id="compose-bottom-bar">
          <span style="font-size:12px;color:var(--text3)" id="compose-sel-hint">Выберите участников</span>
          <button class="compose-create-btn" onclick="_doCreateGroup()" disabled id="compose-create-btn">Создать</button>
        </div>
      ` : ''}
    </div>
  `;
  // Focus search
  setTimeout(() => document.getElementById('compose-search-input')?.focus(), 80);
}

async function _loadComposeUsers() {
  try {
    const res = await api('GET', '/users/all');
    allUsersCache = (res.users || []).filter(u => u.id !== currentUser?.id);
    _renderComposeList(allUsersCache);
  } catch {
    const el = document.getElementById('compose-user-list');
    if (el) el.innerHTML = '<p style="padding:16px;color:var(--text3);text-align:center">Не удалось загрузить</p>';
  }
}

function _renderComposeList(users) {
  const el = document.getElementById('compose-user-list');
  if (!el) return;
  const isGroup = _composePanelMode === 'group';
  if (!users.length) {
    el.innerHTML = '<p style="padding:16px;color:var(--text3);text-align:center">Пользователей не найдено</p>';
    return;
  }
  el.innerHTML = users.map(u => {
    const name = esc(u.display_name || u.username);
    const avatar = u.avatar
      ? `<img src="${u.avatar}" alt="">`
      : esc((u.display_name || u.username || '?')[0].toUpperCase());
    const sub = u.is_online
      ? '<span style="color:#4caf50">в сети</span>'
      : `@${esc(u.username)}`;
    const isSelected = newChatSelectedUsers.some(s => s.id === u.id);
    if (isGroup) {
      return `
        <div class="compose-user-row" onclick="_composeToggleUser('${u.id}','${name}')">
          <div class="chat-item-avatar" style="position:relative">
            ${avatar}
            ${u.is_online ? '<span class="online-dot"></span>' : ''}
          </div>
          <div class="compose-user-info">
            <div class="compose-user-name">${name}</div>
            <div class="compose-user-sub">${sub}</div>
          </div>
          <div class="compose-check${isSelected ? ' checked' : ''}" id="compose-chk-${u.id}">
            ${isSelected ? '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
          </div>
        </div>`;
    } else {
      return `
        <div class="compose-user-row">
          <div class="chat-item-avatar" style="position:relative">
            ${avatar}
            ${u.is_online ? '<span class="online-dot"></span>' : ''}
          </div>
          <div class="compose-user-info">
            <div class="compose-user-name">${name}</div>
            <div class="compose-user-sub">${sub}</div>
          </div>
          <button class="compose-write-btn" onclick="event.stopPropagation();_composeOpenDM('${u.id}')">Написать</button>
        </div>`;
    }
  }).join('');
}

function _composeFilter(q) {
  const query = q.toLowerCase();
  const filtered = query
    ? allUsersCache.filter(u =>
        (u.display_name || '').toLowerCase().includes(query) ||
        (u.username || '').toLowerCase().includes(query))
    : allUsersCache;
  _renderComposeList(filtered);
}

function _switchComposeToGroup() {
  _composePanelMode = 'group';
  newChatSelectedUsers = [];
  const modal = _getComposeModal();
  _renderComposePanel(modal);
  // Re-use cached users
  if (allUsersCache.length) _renderComposeList(allUsersCache);
  else _loadComposeUsers();
}

function _switchComposeToDM() {
  _composePanelMode = 'dm';
  newChatSelectedUsers = [];
  const modal = _getComposeModal();
  _renderComposePanel(modal);
  if (allUsersCache.length) _renderComposeList(allUsersCache);
  else _loadComposeUsers();
}

function _composeToggleUser(userId, name) {
  const idx = newChatSelectedUsers.findIndex(u => u.id === userId);
  if (idx >= 0) {
    newChatSelectedUsers.splice(idx, 1);
  } else {
    newChatSelectedUsers.push({ id: userId, name });
  }
  // Update checkmark
  const chk = document.getElementById(`compose-chk-${userId}`);
  if (chk) {
    const sel = newChatSelectedUsers.some(u => u.id === userId);
    chk.classList.toggle('checked', sel);
    chk.innerHTML = sel
      ? '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>'
      : '';
  }
  // Update bottom bar
  _updateComposeBottomBar();
}

function _updateComposeBottomBar() {
  const hint = document.getElementById('compose-sel-hint');
  const btn = document.getElementById('compose-create-btn');
  if (!hint || !btn) return;
  const sel = newChatSelectedUsers;
  if (!sel.length) {
    hint.innerHTML = '<span style="color:var(--text3)">Выберите участников</span>';
    btn.disabled = true;
  } else {
    hint.innerHTML = sel.map(u =>
      `<span class="compose-chip">${esc(u.name)} <button onclick="event.stopPropagation();_composeRemove('${u.id}')">&times;</button></span>`
    ).join('');
    btn.disabled = false;
  }
}

function _composeRemove(userId) {
  newChatSelectedUsers = newChatSelectedUsers.filter(u => u.id !== userId);
  // Uncheck in list
  const chk = document.getElementById(`compose-chk-${userId}`);
  if (chk) { chk.classList.remove('checked'); chk.innerHTML = ''; }
  _updateComposeBottomBar();
}

async function _composeOpenDM(userId) {
  closeNewChatModal();
  try {
    const chat = await api('POST', '/chats', { type: 'private', members: [userId] });
    switchTab('chats');
    await loadChats();
    openChat(chat.id);
  } catch (e) { toast(e.message, 'error'); }
}

async function _doCreateGroup() {
  if (!newChatSelectedUsers.length) { toast('Выберите хотя бы одного участника', 'error'); return; }
  const name = document.getElementById('compose-group-name')?.value?.trim();
  if (!name) { toast('Введите название беседы', 'error'); document.getElementById('compose-group-name')?.focus(); return; }
  const btn = document.getElementById('compose-create-btn');
  if (btn) btn.disabled = true;
  try {
    const chat = await api('POST', '/chats', {
      type: 'group', name,
      members: newChatSelectedUsers.map(u => u.id)
    });
    closeNewChatModal();
    await loadChats();
    openChat(chat.id);
  } catch (e) {
    toast(e.message, 'error');
    if (btn) btn.disabled = false;
  }
}

function closeNewChatModal() {
  const modal = document.getElementById('new-chat-modal');
  if (modal) modal.classList.remove('show');
}

// legacy aliases kept for backward compat
function createNewChat() { _doCreateGroup(); }
function selectUserForChat(id, name) { _composeToggleUser(id, name); }

// ─── Add members to existing group ───────────────────────────────────────────
async function showAddMembersModal(chatId, existingIds) {
  let modal = document.getElementById('add-members-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'add-members-modal';
    modal.className = 'new-chat-modal';
    modal.addEventListener('click', e => { if (e.target === modal) modal.classList.remove('show'); });
    document.body.appendChild(modal);
  }
  modal.innerHTML = `
    <div class="compose-panel-content">
      <div class="compose-panel-header">
        <button class="compose-close-btn" onclick="this.closest('.new-chat-modal').classList.remove('show')">&times;</button>
        <div class="compose-panel-title">Добавить участников</div>
      </div>
      <div class="compose-search">
        <input type="text" id="add-members-search" placeholder="Поиск..." autocomplete="off"
          oninput="_filterAddMembers(this.value, '${chatId}', existingIds)">
      </div>
      <div class="compose-user-list" id="add-members-list">
        <div class="loader-wrap"><div class="loader"></div></div>
      </div>
    </div>
  `;
  modal.classList.add('show');
  setTimeout(() => document.getElementById('add-members-search')?.focus(), 80);
  try {
    if (!allUsersCache.length) {
      const res = await api('GET', '/users/all');
      allUsersCache = (res.users || []).filter(u => u.id !== currentUser?.id);
    }
    _renderAddMembersList(allUsersCache, chatId, existingIds);
  } catch {
    document.getElementById('add-members-list').innerHTML = '<p style="padding:16px;color:var(--text3);text-align:center">Ошибка загрузки</p>';
  }
}

function _filterAddMembers(q, chatId, existingIds) {
  const query = q.toLowerCase();
  const filtered = query
    ? allUsersCache.filter(u => (u.display_name||'').toLowerCase().includes(query) || (u.username||'').toLowerCase().includes(query))
    : allUsersCache;
  _renderAddMembersList(filtered, chatId, existingIds);
}

function _renderAddMembersList(users, chatId, existingIds) {
  const el = document.getElementById('add-members-list');
  if (!el) return;
  const candidates = users.filter(u => !existingIds.includes(u.id));
  if (!candidates.length) {
    el.innerHTML = '<p style="padding:16px;color:var(--text3);text-align:center">Все пользователи уже в чате</p>';
    return;
  }
  el.innerHTML = candidates.map(u => {
    const name = esc(u.display_name || u.username);
    const avatar = u.avatar
      ? `<img src="${u.avatar}" alt="">`
      : esc((u.display_name || u.username || '?')[0].toUpperCase());
    return `
      <div class="compose-user-row" id="add-row-${u.id}">
        <div class="chat-item-avatar">${avatar}${u.is_online ? '<span class="online-dot"></span>' : ''}</div>
        <div class="compose-user-info">
          <div class="compose-user-name">${name}</div>
          <div class="compose-user-sub">${u.is_online ? '<span style="color:#4caf50">в сети</span>' : '@' + esc(u.username)}</div>
        </div>
        <button class="compose-write-btn" id="add-btn-${u.id}"
          onclick="_addOneMember('${chatId}','${u.id}',this)">Добавить</button>
      </div>`;
  }).join('');
}

async function _addOneMember(chatId, userId, btn) {
  btn.disabled = true;
  btn.textContent = '…';
  try {
    await api('POST', `/chats/${chatId}/members`, { user_ids: [userId] });
    btn.textContent = '✓ Добавлен';
    btn.style.cssText = 'background:rgba(46,204,113,.15);color:#2ecc71;border-color:rgba(46,204,113,.3);pointer-events:none';
    // Refresh group info panel if open
    const panel = document.getElementById('chat-group-panel');
    if (panel) { showGroupInfo(chatId); showGroupInfo(chatId); }
  } catch (e) {
    btn.disabled = false;
    btn.textContent = 'Добавить';
    toast(e.message, 'error');
  }
}

async function startPrivateChat(userId) {
  if (!currentUser) { showAuthModal('login'); return; }
  try {
    const chat = await api('POST', '/chats', { type: 'private', members: [userId] });
    switchTab('chats');
    await loadChats();
    openChat(chat.id);
  } catch (e) { toast(e.message, 'error'); }
}

// ═══ Group info ═══
async function showGroupInfo(chatId) {
  try {
    const chat = await api('GET', `/chats/${chatId}`);
    const isCreator = chat.creator_id === currentUser?.id;
    const isAdmin = (chat.admins || []).includes(currentUser?.id);
    const members = chat.member_details || [];

    const main = $('chat-main');
    const header = main.querySelector('.chat-main-header');
    let infoPanel = document.getElementById('chat-group-panel');
    if (infoPanel) { infoPanel.remove(); return; }

    infoPanel = document.createElement('div');
    infoPanel.id = 'chat-group-panel';
    infoPanel.className = 'chat-group-info';
    infoPanel.innerHTML = `
      <h4 style="margin-bottom:8px">${esc(chat.name || 'Группа')}</h4>
      <p style="font-size:12px;color:var(--text3);margin-bottom:12px">${members.length} участников</p>
      ${isAdmin ? `<button class="btn-outline" onclick="showAddMembersModal('${chatId}',[${members.map(m=>`'${m.id}'`).join(',')}])" style="margin-bottom:12px;font-size:12px">+ Добавить участников</button>` : ''}
      <div class="chat-member-list">
        ${members.map(m => `
          <div class="chat-member-item">
            <div class="chat-item-avatar">${m.avatar ? `<img src="${m.avatar}" alt="">` : esc((m.display_name || m.username || '?')[0].toUpperCase())}</div>
            <span>${esc(m.display_name || m.username)}</span>
            ${m.id === chat.creator_id ? '<span class="chat-member-role">создатель</span>' :
              (chat.admins || []).includes(m.id) ? '<span class="chat-member-role">админ</span>' : ''}
            ${isCreator && m.id !== currentUser?.id ? `<button class="edit-btn" onclick="toggleAdmin('${chatId}','${m.id}',${(chat.admins||[]).includes(m.id)})" title="${(chat.admins||[]).includes(m.id) ? 'Снять админа' : 'Сделать админом'}" style="margin-left:auto">${ICONS.edit}</button>` : ''}
            ${(isAdmin || m.id === currentUser?.id) && m.id !== chat.creator_id ? `<button class="edit-btn" onclick="removeMember('${chatId}','${m.id}')" title="Удалить" style="color:var(--red)">${ICONS.x}</button>` : ''}
          </div>
        `).join('')}
      </div>
    `;
    header.after(infoPanel);
  } catch (e) { toast(e.message, 'error'); }
}

async function toggleAdmin(chatId, userId, isAdmin) {
  try {
    if (isAdmin) await api('DELETE', `/chats/${chatId}/admins/${userId}`);
    else await api('POST', `/chats/${chatId}/admins/${userId}`);
    showGroupInfo(chatId); // Refresh
    showGroupInfo(chatId);
  } catch (e) { toast(e.message, 'error'); }
}

async function removeMember(chatId, userId) {
  try {
    await api('DELETE', `/chats/${chatId}/members/${userId}`);
    if (userId === currentUser?.id) {
      closeChatView();
      loadChats();
    } else {
      showGroupInfo(chatId); showGroupInfo(chatId);
    }
  } catch (e) { toast(e.message, 'error'); }
}

// ═══ Push notification permission ═══
function requestNotificationPermission() {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
  }
}

// ═══════════════════════════════════════════════════════
// ADMIN PANEL
// ═══════════════════════════════════════════════════════

let adminServersCache = [];

async function loadAdminPanel() {
  const panel = $('admin-panel');
  if (!panel) return;
  if (!currentUser || currentUser.role !== 'owner') {
    panel.innerHTML = '<div class="empty-state"><p>Нет доступа</p></div>';
    return;
  }
  panel.innerHTML = '<div class="loader-wrap"><div class="loader"></div></div>';
  try {
    const { users } = await api('GET', '/admin/users');
    renderAdminUsers(users);
  } catch (e) {
    panel.innerHTML = `<div class="empty-state"><p>Ошибка: ${esc(e.message)}</p></div>`;
  }
}

function renderAdminUsers(users) {
  const panel = $('admin-panel');
  const total = users.length;
  const blocked = users.filter(u => u.blocked).length;

  const roleLabel = r => ({ owner: 'Владелец', moderator: 'Модератор', user: 'Пользователь' }[r] || r);
  const roleCls = r => ({ owner: 'admin-role-owner', moderator: 'admin-role-mod', user: 'admin-role-user' }[r] || 'admin-role-user');

  panel.innerHTML = `
    <div class="admin-wrap">
      <div class="admin-top">
        <h2 class="admin-title">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          Панель администратора
        </h2>
        <div class="admin-stats-row">
          <div class="admin-stat-card"><div class="admin-stat-val">${total}</div><div class="admin-stat-lbl">Пользователей</div></div>
          <div class="admin-stat-card"><div class="admin-stat-val">${blocked}</div><div class="admin-stat-lbl">Заблокировано</div></div>
          <div class="admin-stat-card"><div class="admin-stat-val">${users.filter(u => u.role === 'owner').length}</div><div class="admin-stat-lbl">Владельцев</div></div>
          <div class="admin-stat-card"><div class="admin-stat-val">${users.filter(u => u.role === 'moderator').length}</div><div class="admin-stat-lbl">Модераторов</div></div>
        </div>
      </div>
      <div class="admin-table-wrap">
        <table class="admin-table">
          <thead>
            <tr>
              <th>Пользователь</th>
              <th>Email / Логин</th>
              <th>Роль</th>
              <th>Регистрация</th>
              <th>Статус</th>
              <th>Действия</th>
            </tr>
          </thead>
          <tbody>
            ${users.map(u => {
              const isMe = u.id === currentUser?.id;
              const name = esc(u.display_name || u.username || '?');
              const initial = (u.display_name || u.username || '?')[0].toUpperCase();
              return `
              <tr class="${u.blocked ? 'admin-row-blocked' : ''}">
                <td>
                  <div class="admin-user-cell">
                    <div class="admin-avatar-wrap">
                      <div class="admin-avatar">${u.avatar ? `<img src="${esc(u.avatar)}" alt="">` : initial}</div>
                    </div>
                    <div class="admin-user-info">
                      <div class="admin-user-name">${name}${isMe ? ' <span class="admin-me-badge">Вы</span>' : ''}</div>
                      <div class="admin-user-login">@${esc(u.username || '—')}</div>
                    </div>
                  </div>
                </td>
                <td class="admin-email-cell">${esc(u.email || '—')}</td>
                <td>
                  <select class="admin-role-select" onchange="adminSetRole('${u.id}', this.value)" ${isMe ? 'disabled title="Нельзя менять свою роль"' : ''}>
                    <option value="user" ${u.role === 'user' ? 'selected' : ''}>Пользователь</option>
                    <option value="moderator" ${u.role === 'moderator' ? 'selected' : ''}>Модератор</option>
                    <option value="owner" ${u.role === 'owner' ? 'selected' : ''}>Владелец</option>
                  </select>
                </td>
                <td class="admin-date-cell">${fmtDate(u.created_at)}</td>
                <td>
                  <span class="admin-status-badge ${u.blocked ? 'admin-status-blocked' : 'admin-status-ok'}">
                    ${u.blocked ? 'Заблок.' : 'Активен'}
                  </span>
                </td>
                <td class="admin-actions-cell">
                  <button class="admin-action-btn admin-btn-pwd" title="Сбросить пароль" onclick="adminShowResetPwd('${u.id}', '${name}')">
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                    Пароль
                  </button>
                  ${!isMe ? `
                  <button class="admin-action-btn ${u.blocked ? 'admin-btn-unblock' : 'admin-btn-block'}" title="${u.blocked ? 'Разблокировать' : 'Заблокировать'}" onclick="adminToggleBlock('${u.id}', '${name}', ${u.blocked ? 'true' : 'false'})">
                    ${u.blocked
                      ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg> Разблок.'
                      : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg> Блок'
                    }
                  </button>
                  <button class="admin-action-btn admin-btn-del" title="Удалить пользователя" onclick="adminDeleteUser('${u.id}', '${name}')">
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                  </button>` : ''}
                </td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>

      <div class="admin-servers-block">
        <h3 class="admin-subtitle">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><line x1="6" y1="7" x2="6.01" y2="7"/><line x1="6" y1="17" x2="6.01" y2="17"/></svg>
          Серверы для мобильного приложения
        </h3>
        <p class="admin-servers-hint">Список адресов, которые мобильное приложение предлагает при выборе сервера. Меняется здесь — подхватывается всеми установленными приложениями автоматически, без обновления APK.</p>
        <div id="admin-servers-list"><div class="loader-wrap"><div class="loader"></div></div></div>
        <div class="admin-server-add-row">
          <input type="text" id="admin-server-name" class="input" placeholder="Название (необязательно)">
          <input type="text" id="admin-server-url" class="input" placeholder="Адрес, например chat.example.com:8000">
          <button class="btn-accent" onclick="adminAddServer()">Добавить</button>
        </div>
      </div>

      <div class="admin-servers-block admin-danger-block">
        <h3 class="admin-subtitle">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10,8 16,12 10,16" fill="currentColor"/></svg>
          Видео
        </h3>
        <p class="admin-servers-hint">
          Сейчас на платформе: <b id="admin-video-count">…</b> видео.
          Удаление ниже стирает их полностью — и записи, и файлы (исходники, HLS, превью) — без возможности восстановить.
        </p>
        <button class="admin-danger-btn" onclick="adminDeleteAllVideos()">Удалить все видео с платформы</button>
      </div>
    </div>
  `;
  loadAdminServers();
  loadAdminVideoCount();
}

async function loadAdminVideoCount() {
  const el = $('admin-video-count');
  if (!el) return;
  try {
    const { count } = await api('GET', '/admin/videos/count');
    el.textContent = count;
  } catch (e) {
    el.textContent = '?';
  }
}

async function adminDeleteAllVideos() {
  const typed = prompt('Это необратимо удалит ВСЕ видео на платформе (записи и файлы).\nЧтобы подтвердить, введите слово УДАЛИТЬ:');
  if (typed !== 'УДАЛИТЬ') {
    if (typed !== null) toast('Не подтверждено — ничего не удалено', 'info');
    return;
  }
  try {
    const res = await api('DELETE', '/admin/videos');
    toast(`Удалено видео: ${res.deleted}`, 'success');
    loadAdminVideoCount();
  } catch (e) {
    toast(e.message || 'Ошибка', 'error');
  }
}

async function loadAdminServers() {
  const el = $('admin-servers-list');
  if (!el) return;
  try {
    const { servers } = await api('GET', '/admin/servers');
    adminServersCache = servers;
    renderAdminServers();
  } catch (e) {
    el.innerHTML = `<p style="color:var(--text3);font-size:13px">Ошибка: ${esc(e.message)}</p>`;
  }
}

function renderAdminServers() {
  const el = $('admin-servers-list');
  if (!el) return;
  if (!adminServersCache.length) {
    el.innerHTML = '<p style="color:var(--text3);font-size:13px">Список пуст — добавьте хотя бы один адрес ниже.</p>';
    return;
  }
  el.innerHTML = adminServersCache.map(s => `
    <div class="admin-server-row" data-id="${s.id}">
      <div class="admin-server-info">
        <div class="admin-server-name">${esc(s.name || 'Без названия')}</div>
        <div class="admin-server-url">${esc(s.url)}</div>
      </div>
      <button class="admin-action-btn admin-btn-del" title="Удалить" onclick="adminDeleteServer('${s.id}')">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
      </button>
    </div>
  `).join('');
}

async function adminAddServer() {
  const nameEl = $('admin-server-name');
  const urlEl = $('admin-server-url');
  const url = urlEl.value.trim();
  if (!url) { toast('Введите адрес', 'error'); return; }
  try {
    await api('POST', '/admin/servers', { name: nameEl.value.trim(), url });
    nameEl.value = '';
    urlEl.value = '';
    toast('Адрес добавлен', 'success');
    loadAdminServers();
  } catch (e) { toast(e.message, 'error'); }
}

async function adminDeleteServer(id) {
  if (!confirm('Удалить этот адрес из списка?')) return;
  try {
    await api('DELETE', `/admin/servers/${id}`);
    adminServersCache = adminServersCache.filter(s => s.id !== id);
    renderAdminServers();
  } catch (e) { toast(e.message, 'error'); }
}

async function adminSetRole(userId, role) {
  try {
    await api('PUT', `/admin/users/${userId}/role`, { role });
    toast('Роль обновлена', 'success');
    loadAdminPanel();
  } catch (e) {
    toast(e.message, 'error');
    loadAdminPanel(); // revert select UI
  }
}

let _adminPwdUserId = null;
function adminShowResetPwd(userId, displayName) {
  _adminPwdUserId = userId;
  $('admin-pwd-title').textContent = `Сброс пароля — ${displayName}`;
  $('admin-pwd-body').innerHTML = `
    <p style="margin-bottom:12px;color:var(--text2);font-size:14px">Введите новый пароль для этого пользователя</p>
    <input type="password" id="admin-new-pwd" class="input-field" placeholder="Минимум 6 символов" autocomplete="new-password" style="width:100%;margin-bottom:16px" onkeydown="if(event.key==='Enter')adminConfirmResetPwd()">
    <button class="btn-accent" style="width:100%" onclick="adminConfirmResetPwd()">Сохранить пароль</button>
  `;
  $('admin-pwd-modal').classList.add('show');
  setTimeout(() => $('admin-new-pwd')?.focus(), 80);
}

function closeAdminPwdModal() {
  $('admin-pwd-modal').classList.remove('show');
  _adminPwdUserId = null;
}

async function adminConfirmResetPwd() {
  const pwd = $('admin-new-pwd')?.value?.trim() || '';
  if (pwd.length < 6) { toast('Пароль минимум 6 символов', 'error'); return; }
  try {
    await api('POST', `/admin/users/${_adminPwdUserId}/reset-password`, { new_password: pwd });
    toast('Пароль изменён', 'success');
    closeAdminPwdModal();
  } catch (e) { toast(e.message, 'error'); }
}

async function adminToggleBlock(userId, name, isBlocked) {
  const msg = isBlocked
    ? `Разблокировать пользователя «${name}»?`
    : `Заблокировать пользователя «${name}»?\nОн не сможет войти в аккаунт.`;
  if (!confirm(msg)) return;
  try {
    const res = await api('POST', `/admin/users/${userId}/block`);
    toast(res.blocked ? 'Пользователь заблокирован' : 'Пользователь разблокирован', 'success');
    loadAdminPanel();
  } catch (e) { toast(e.message, 'error'); }
}

async function adminDeleteUser(userId, name) {
  if (!confirm(`Удалить пользователя «${name}»?\nЭто действие необратимо.`)) return;
  try {
    await api('DELETE', `/admin/users/${userId}`);
    toast('Пользователь удалён', 'success');
    loadAdminPanel();
  } catch (e) { toast(e.message, 'error'); }
}
