/* Notifications: a desktop notification and a short sound when a message arrives while you're
   not looking at that chat. DMs and groups always count; public rooms only when someone
   @mentions you. Incoming calls also raise a notification when the tab is in the background.
   Settings live in this browser (localStorage). Uses helpers and state from chat.js
   (el, $, toast, socket, state, convKey, msgConvKey, openConv, renderMe, closeMenu). */

const NOTIFY_KEY = 'textug:notify';
const NOTIFY_BANNER_KEY = 'textug:notify-banner-dismissed';
const canNotify = 'Notification' in window && window.isSecureContext;

function loadNotifySettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(NOTIFY_KEY)) || {}; } catch {}
  return { desktop: saved.desktop ?? true, sound: saved.sound ?? true };
}
const notifySettings = loadNotifySettings();
function saveNotifySettings() {
  try { localStorage.setItem(NOTIFY_KEY, JSON.stringify(notifySettings)); } catch {}
}
const desktopOn = () => canNotify && notifySettings.desktop && Notification.permission === 'granted';

// ---------- sound (generated, so there's no audio file to load) ----------

let audioCtx = null;
// Browsers only allow sound after the person has interacted with the page.
function unlockAudio() {
  if (audioCtx) return;
  try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { audioCtx = null; }
}
window.addEventListener('pointerdown', unlockAudio, { once: true, capture: true });
window.addEventListener('keydown', unlockAudio, { once: true, capture: true });

let lastSound = 0;
function playPing() {
  if (!notifySettings.sound || !audioCtx || Date.now() - lastSound < 1200) return;
  lastSound = Date.now();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  const now = audioCtx.currentTime;
  // two soft rising notes
  [[880, 0], [1320, 0.11]].forEach(([freq, at]) => {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, now + at);
    gain.gain.exponentialRampToValueAtTime(0.18, now + at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.22);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(now + at);
    osc.stop(now + at + 0.25);
  });
}

// ---------- desktop notifications ----------

function showNotification(title, body, { tag, onClick, requireInteraction = false, icon } = {}) {
  if (!desktopOn()) return;
  try {
    const n = new Notification(title, { body, tag, renotify: !!tag, icon: icon || '/favicon.svg', requireInteraction });
    n.onclick = () => { window.focus(); n.close(); onClick?.(); };
    if (!requireInteraction) setTimeout(() => n.close(), 8000);
  } catch { /* some browsers only allow notifications from a service worker */ }
}

function messagePreview(m) {
  if (m.body) return m.body.length > 140 ? `${m.body.slice(0, 140)}…` : m.body;
  if (m.image) return 'Sent a photo';
  if (m.audio) return 'Sent a voice note';
  return 'New message';
}

function mentionsMe(m) {
  if (!state.me?.username || !m.body) return false;
  return new RegExp(`(^|[^\\w])@${state.me.username}(?![\\w])`, 'i').test(m.body);
}

socket.on('message', (m) => {
  if (!state.me || m.system || m.senderId === state.me.id || isBlocked(m.senderId)) return;
  const key = msgConvKey(m);
  const conv = m.groupId != null ? { type: 'group', id: m.groupId }
    : m.roomId != null ? { type: 'room', id: m.roomId }
      : { type: 'dm', id: m.senderId };
  if (conv.type === 'room' && !mentionsMe(m)) return;

  const looking = !document.hidden && document.hasFocus()
    && state.view === 'chats' && state.active && convKey(state.active) === key;
  if (looking) return;
  // an open, focused pop-up for this chat counts as looking too
  const p = typeof popups !== 'undefined' ? popups.get(key) : null;
  if (p && !p.minimized && document.activeElement === p.input && !document.hidden) return;

  playPing();
  if (!document.hidden && document.hasFocus()) return; // you're in the app: the unread badge is enough

  const sender = m.sender.displayName;
  let title = sender;
  let body = messagePreview(m);
  if (conv.type === 'group') {
    title = state.groups.get(conv.id)?.name ?? 'Group';
    body = `${sender}: ${body}`;
  } else if (conv.type === 'room') {
    title = `${sender} mentioned you in #${state.rooms.find((r) => r.id === conv.id)?.name ?? 'room'}`;
  }
  const icon = m.sender.avatar ? `/uploads/${encodeURIComponent(m.sender.avatar)}` : undefined;
  showNotification(title, body, { tag: key, icon, onClick: () => openConv(conv) });
});

// incoming calls (the ringing screen is already shown inside the page)
socket.on('call:incoming', ({ kind, from }) => {
  if (!document.hidden && document.hasFocus()) return;
  showNotification(`Incoming ${kind === 'video' ? 'video' : 'audio'} call`, `${from.displayName} is calling you`, {
    tag: 'call', requireInteraction: true,
  });
});
socket.on('gcall:ring', ({ groupName, kind, from }) => {
  if (!document.hidden && document.hasFocus()) return;
  showNotification(`${groupName}: group ${kind === 'video' ? 'video' : 'audio'} call`, `${from.displayName} started a call`, {
    tag: 'gcall', requireInteraction: true,
  });
});

// ---------- turning it on ----------

async function enableDesktopNotifications() {
  if (!canNotify) {
    toast(window.isSecureContext ? 'This browser doesn’t support notifications.' : 'Notifications need a secure connection (https or localhost).');
    return false;
  }
  let permission = Notification.permission;
  if (permission === 'default') permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    toast('Notifications are blocked for this site. Allow them in your browser’s site settings.');
    return false;
  }
  notifySettings.desktop = true;
  saveNotifySettings();
  toast('Desktop notifications are on.');
  return true;
}

function renderNotifyBanner() {
  let dismissed = false;
  try { dismissed = localStorage.getItem(NOTIFY_BANNER_KEY) === '1'; } catch {}
  $('notify-banner').hidden = !canNotify || dismissed || Notification.permission !== 'default';
}
$('notify-enable').addEventListener('click', async () => {
  unlockAudio();
  await enableDesktopNotifications();
  renderNotifyBanner();
  renderMe();
});
$('notify-dismiss').addEventListener('click', () => {
  try { localStorage.setItem(NOTIFY_BANNER_KEY, '1'); } catch {}
  renderNotifyBanner();
});
renderNotifyBanner();

// Profile menu switches.
function notifyMenuItems() {
  const on = desktopOn();
  return [
    el('button', {
      type: 'button', class: 'menu-item', role: 'menuitemcheckbox', 'aria-checked': String(on),
      onclick: async () => {
        if (on) {
          notifySettings.desktop = false;
          saveNotifySettings();
          toast('Desktop notifications are off.');
        } else {
          await enableDesktopNotifications();
        }
        renderNotifyBanner();
        renderMe();
      },
    }, el('span', { class: 'menu-icon' }, icon(on ? 'bell' : 'bellOff')), el('span', {}, `Desktop notifications: ${on ? 'On' : 'Off'}`)),
    el('button', {
      type: 'button', class: 'menu-item', role: 'menuitemcheckbox', 'aria-checked': String(notifySettings.sound),
      onclick: () => {
        notifySettings.sound = !notifySettings.sound;
        saveNotifySettings();
        unlockAudio();
        if (notifySettings.sound) { lastSound = 0; playPing(); }
        renderMe();
      },
    }, el('span', { class: 'menu-icon' }, icon(notifySettings.sound ? 'volume' : 'volumeOff')), el('span', {}, `Message sounds: ${notifySettings.sound ? 'On' : 'Off'}`)),
  ];
}
