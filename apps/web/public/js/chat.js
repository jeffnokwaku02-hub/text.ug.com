/* global io */
const $ = (id) => document.getElementById(id);

// Let replaceChildren() skip null/false, like el() does, so optional children can be written
// inline as `cond ? node : null`. (Natively the browser would insert the text "null".)
const nativeReplaceChildren = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function replaceChildren(...nodes) {
  return nativeReplaceChildren.apply(this, nodes.filter((n) => n != null && n !== false));
};

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

const state = {
  me: null,
  rooms: [],
  people: new Map(), // id -> person
  active: null, // { type, id }
  histories: new Map(), // convKey -> messages[]
  unread: new Map(), // convKey -> count
  typing: new Map(), // convKey -> Map(userId -> { name, timer })
  friends: new Map(), // userId -> 'friends' | 'outgoing' | 'incoming'
  groups: new Map(), // groupId -> { id, name, ownerId, members: [{ id, displayName, isAnon }] }
  groupCalls: new Map(), // groupId -> { callId, kind, userIds } for calls in progress
  view: 'home', // 'home' | 'chats' | 'friends' | 'market' | 'stories' | 'pages' | 'events'
  filter: '',
  blocks: new Set(), // ids of people you blocked
  hasMore: new Map(), // convKey -> true if older messages can still be loaded
  replyTo: null, // the message you're replying to in the main composer
};
const isBlocked = (userId) => state.blocks.has(userId);

const convKey = (c) => `${c.type}:${c.id}`;
const msgConvKey = (m) =>
  m.roomId != null ? `room:${m.roomId}`
    : m.groupId != null ? `group:${m.groupId}`
      : `dm:${m.senderId === state.me.id ? m.recipientId : m.senderId}`;
const call = (name, ...args) => (typeof window[name] === 'function' ? window[name](...args) : undefined);

// ---------- avatars & formatting ----------

function colorFor(id) {
  const hues = [210, 260, 330, 15, 40, 150, 180, 290];
  return `hsl(${hues[id % hues.length]} 65% 50%)`;
}
function initials(name) {
  const parts = name.replace(/#\d+$/, '').trim().split(/\s+/);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || '?';
}
// The person's current profile picture (looked up live, so a new photo shows up everywhere).
function avatarPic(user) {
  if (state.me && user.id === state.me.id) return state.me.avatar ?? null;
  const p = state.people.get(user.id);
  return p ? p.avatar ?? null : user.avatar ?? null;
}
const picUrl = (name) => `/uploads/${encodeURIComponent(name)}`;

function avatar(user, size = '') {
  const pic = avatarPic(user);
  if (pic) {
    return el('span', { class: `avatar has-pic ${size}`, 'aria-hidden': 'true' },
      el('img', { src: picUrl(pic), alt: '', loading: 'lazy', draggable: 'false' }));
  }
  return el('span', { class: `avatar ${size}`, style: `background:${colorFor(user.id)}`, 'aria-hidden': 'true' }, initials(user.displayName));
}
function groupAvatar(g, size = '') {
  return el('span', { class: `avatar group-avatar ${size}`, style: `background:${colorFor(g.id + 3)}`, 'aria-hidden': 'true' }, initials(g.name));
}
function roomAvatar(size = '') {
  return el('span', { class: `avatar room-avatar ${size}`, 'aria-hidden': 'true' }, '#');
}
// Avatar (with online dot for people) for any conversation.
function convAvatar(c, size = 'lg') {
  if (c.type === 'room') return roomAvatar(size);
  if (c.type === 'group') {
    const g = state.groups.get(c.id);
    return groupAvatar(g || { id: c.id, name: 'Group' }, size);
  }
  const p = state.people.get(c.id) || { id: c.id, displayName: '?' };
  return el('span', { class: 'avatar-wrap' }, avatar(p, size), el('span', { class: `dot ${p.online ? 'on' : ''}` }));
}
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function fmtDay(t) {
  const d = new Date(t);
  const today = new Date();
  const yest = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

// "Active now", "Active 5m ago", … based on presence and last-seen time.
function activeLabel(p) {
  if (!p) return '';
  if (p.online) return 'Active now';
  if (!p.lastSeen) return 'Offline';
  const mins = Math.floor((Date.now() - p.lastSeen) / 60000);
  if (mins < 1) return 'Active just now';
  if (mins < 60) return `Active ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Active ${hours}h ago`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `Active ${days}d ago` : 'Offline';
}

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 3000);
}

// ---------- sidebar ----------

const ICONS = {
  logout: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3h9a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-9v-2h9V5h-9V3zM8.5 7.5 10 9l-2 2h8v2H8l2 2-1.5 1.5L4 12l4.5-4.5z"/></svg>',
  user: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zm0 2c-4 0-9 2-9 5.5V22h18v-2.5C21 16 16 14 12 14z"/></svg>',
  camera: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l1.8 2H20a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3.2L9 3zm3 4.5a5 5 0 1 0 0 10 5 5 0 0 0 0-10zm0 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l1 2h4v2H4V5h4l1-2zm-3 6h12l-1 12H7L6 9zm4 2v8h2v-8h-2zm3 0v8h2v-8h-2z"/></svg>',
};
const iconSpan = (name, cls = 'menu-icon') => {
  const s = el('span', { class: cls });
  s.innerHTML = ICONS[name];
  return s;
};

// Profile button + dropdown in the top bar.
function renderMe() {
  const me = state.me;
  $('profile-btn').replaceChildren(avatar(me));
  $('profile-btn').title = me.displayName;
  const cameraBadge = iconSpan('camera', 'menu-avatar-cam');
  $('profile-menu').replaceChildren(
    el('div', { class: 'menu-card' },
      el('button', { type: 'button', class: 'menu-avatar', title: 'Change profile picture', 'aria-label': 'Change profile picture', onclick: pickAvatar },
        avatar(me, 'lg'), cameraBadge),
      el('div', { class: 'menu-who' },
        el('strong', {}, me.displayName),
        el('small', {}, me.isPersona ? `Anonymous mode · only you know it’s @${me.account.username}`
          : me.isAnon ? 'Anonymous session' : `@${me.username}`)
      )
    ),
    el('button', { type: 'button', class: 'menu-item', role: 'menuitem', onclick: pickAvatar },
      iconSpan('camera'), el('span', {}, me.avatar ? 'Change profile picture' : 'Add a profile picture')),
    me.avatar
      ? el('button', { type: 'button', class: 'menu-item', role: 'menuitem', onclick: removeAvatar },
        iconSpan('trash'), el('span', {}, 'Remove profile picture'))
      : null,
    ...(call('anonMenuItems') || []),
    ...(call('notifyMenuItems') || []),
    call('blockedMenuItem'),
    me.isAnon && !me.isPersona
      ? el('button', { type: 'button', class: 'menu-item', role: 'menuitem', onclick: () => { closeMenu(); openPublicDialog(); } },
        iconSpan('user'), el('span', {}, 'Go public: create an account'))
      : null,
    el('button', { type: 'button', class: 'menu-item', role: 'menuitem', onclick: logout },
      iconSpan('logout'), el('span', {}, me.isAnon && !me.isPersona ? 'Leave (ends anonymous session)' : 'Log out'))
  );
}

function badge(key) {
  const n = state.unread.get(key);
  return n ? el('span', { class: 'badge' }, n > 99 ? '99+' : String(n)) : null;
}

// One two-line row in the chat list, Messenger style.
function convRow(conv, name, sub, extra = []) {
  const key = convKey(conv);
  const active = state.active && convKey(state.active) === key;
  return el('li', {},
    el('button', {
      type: 'button',
      class: `conv ${active ? 'active' : ''} ${state.unread.get(key) ? 'has-unread' : ''}`,
      onclick: () => openConv(conv),
    },
      convAvatar(conv),
      el('span', { class: 'conv-text' },
        el('span', { class: 'conv-name' }, name, ...extra),
        el('span', { class: 'conv-sub' }, sub)
      ),
      badge(key)
    )
  );
}

function renderLists() {
  const f = state.filter.toLowerCase();

  const groups = [...state.groups.values()]
    .filter((g) => g.name.toLowerCase().includes(f))
    .sort((a, b) => a.name.localeCompare(b.name));
  $('group-list').replaceChildren(
    ...groups.map((g) => {
      const live = state.groupCalls.get(g.id);
      return convRow({ type: 'group', id: g.id }, g.name,
        live ? `Call in progress · ${live.userIds.length} in call` : `${g.members.length} members`);
    }),
    groups.length ? null : el('li', { class: 'empty' },
      f ? 'No groups found' : el('button', { type: 'button', class: 'link-btn', onclick: () => call('openGroupDialog') }, 'Create your first group chat'))
  );

  const rooms = state.rooms.filter((r) => r.name.includes(f));
  $('room-list').replaceChildren(
    ...rooms.map((r) => convRow({ type: 'room', id: r.id }, r.name, 'Public room')),
    rooms.length ? null : el('li', { class: 'empty' }, 'No rooms found')
  );

  const people = [...state.people.values()]
    .filter((p) => p.id !== state.me.id)
    .filter((p) => p.displayName.toLowerCase().includes(f) || (p.username || '').toLowerCase().includes(f))
    .sort((a, b) => {
      const fa = state.friends.get(a.id) === 'friends';
      const fb = state.friends.get(b.id) === 'friends';
      return fb - fa || b.online - a.online || a.displayName.localeCompare(b.displayName);
    });

  $('people-list').replaceChildren(
    ...people.map((p) => {
      const rel = state.friends.get(p.id);
      const sub = [activeLabel(p), rel === 'friends' ? 'Friend' : null].filter(Boolean).join(' · ');
      return convRow({ type: 'dm', id: p.id }, p.displayName, sub, [
        p.isAnon ? el('span', { class: 'tag' }, 'anon') : null,
        isBlocked(p.id) ? el('span', { class: 'tag blocked' }, 'blocked') : null,
        rel === 'incoming' ? el('span', { class: 'tag request', title: 'Sent you a friend request' }, 'request') : null,
      ]);
    }),
    people.length ? null : el('li', { class: 'empty' }, f ? 'No one found' : 'No one else here yet')
  );

  call('renderContacts');
  call('renderHomeSide');
  call('renderFriendsPage');
  call('renderDock');

  const total = [...state.unread.values()].reduce((a, b) => a + b, 0);
  $('chats-badge').hidden = !total;
  $('chats-badge').textContent = total > 99 ? '99+' : String(total);
  document.title = total ? `(${total}) TextUG` : 'TextUG';
}

// ---------- top-level views (Chats / Friends / Stories) ----------

const VIEWS = ['home', 'chats', 'friends', 'market', 'stories', 'pages', 'events', 'anoncall'];
function setView(view) {
  if (!VIEWS.includes(view)) view = 'home';
  const was = state.view;
  state.view = view;
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== view;
  document.querySelectorAll('.tb-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.view === view);
    t.setAttribute('aria-current', t.dataset.view === view ? 'page' : 'false');
  });
  try { sessionStorage.setItem('textug:view', view); } catch {}
  if (view === 'friends') call('renderFriendsPage');
  if (view === 'stories') call('renderStoryCards');
  // coming back to the open chat: it's read now
  if (view === 'chats' && was !== 'chats' && state.active && state.me) {
    if (state.unread.delete(convKey(state.active))) renderLists();
    if (!document.hidden) call('markRead', state.active);
  }
  // feature modules (feed, marketplace, pages, events) load their data when shown
  document.dispatchEvent(new CustomEvent('viewshown', { detail: view }));
}
document.querySelectorAll('.tb-tab').forEach((t) => t.addEventListener('click', () => setView(t.dataset.view)));

// profile dropdown
function closeMenu() {
  $('profile-menu').hidden = true;
  $('profile-btn').setAttribute('aria-expanded', 'false');
}
$('profile-btn').addEventListener('click', () => {
  const open = $('profile-menu').hidden;
  $('profile-menu').hidden = !open;
  $('profile-btn').setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (e) => {
  const path = e.composedPath();
  if (!$('profile-menu').hidden && !path.includes($('profile-menu')) && !path.includes($('profile-btn'))) closeMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

// ---------- chat panel ----------

function convInfo(c) {
  if (c.type === 'room') {
    const r = state.rooms.find((x) => x.id === c.id);
    return { title: `#${r?.name ?? 'room'}`, sub: 'Public room · everyone can read' };
  }
  if (c.type === 'group') {
    const g = state.groups.get(c.id);
    const online = g ? g.members.filter((m) => m.id !== state.me.id && state.people.get(m.id)?.online).length : 0;
    return {
      title: g?.name ?? 'Group',
      sub: g ? `${g.members.length} members${online ? ` · ${online} active now` : ''}` : '',
    };
  }
  const p = state.people.get(c.id);
  return {
    title: p?.displayName ?? 'Unknown user',
    sub: `${p?.isAnon ? 'Anonymous · ' : p?.username ? `@${p.username} · ` : ''}${activeLabel(p)}`,
  };
}

function renderHeader() {
  if (!state.active) return;
  const info = convInfo(state.active);
  $('chat-avatar').replaceChildren(convAvatar(state.active, ''));
  $('chat-title').textContent = info.title;
  $('chat-sub').textContent = info.sub;
  $('chat-actions').replaceChildren();
  if (state.active.type === 'dm' && !isBlocked(state.active.id)) { call('renderFriendActions'); call('renderCallActions'); }
  if (state.active.type === 'group') { call('renderGroupActions'); call('renderGroupCallActions'); }
  if (state.active.type === 'dm') call('renderSafetyActions');
  call('renderBlockedBar');
}

function isNearBottom() {
  const m = $('messages');
  return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
}
const scrollToBottom = () => { const m = $('messages'); m.scrollTop = m.scrollHeight; };
// Remember whether the reader is at the bottom, so late-loading images keep them there.
let stickToBottom = true;
$('messages').addEventListener('scroll', () => { stickToBottom = isNearBottom(); });

// Touch screens have no hover, so tapping a message shows its React / Reply / More buttons
// (style.css hides them until then). Tapping elsewhere hides them again.
const noHover = matchMedia('(hover: none)');
$('messages').addEventListener('click', (e) => {
  if (!noHover.matches) return;
  if (e.target.closest('a, button, img, video, audio, input, textarea')) return;
  const msg = e.target.closest('.bubble-row') ? e.target.closest('.msg') : null;
  for (const open of $('messages').querySelectorAll('.msg.show-actions')) if (open !== msg) open.classList.remove('show-actions');
  if (msg) msg.classList.toggle('show-actions');
});

function messageNode(m, prev, convType = state.active?.type) {
  const mine = m.senderId === state.me.id;
  const sameDay = prev && new Date(prev.createdAt).toDateString() === new Date(m.createdAt).toDateString();
  const grouped = prev && !prev.system && !m.system && prev.senderId === m.senderId
    && m.createdAt - prev.createdAt < 5 * 60 * 1000 && sameDay;
  const nodes = [];
  if (!sameDay) nodes.push(el('div', { class: 'day' }, el('span', {}, fmtDay(m.createdAt))));
  if (m.system) {
    nodes.push(el('div', { class: 'system-msg', title: new Date(m.createdAt).toLocaleString() }, m.body));
    return nodes;
  }
  // People you blocked are hidden in rooms and groups (a DM with them keeps its history).
  if (!mine && convType !== 'dm' && isBlocked(m.senderId)) return nodes;
  // DMs don't need the sender's name on every message
  const showName = !mine && convType !== 'dm';
  nodes.push(
    el('div', { class: `msg ${mine ? 'mine' : ''} ${grouped ? 'grouped' : ''}`, 'data-mid': m.id },
      mine || grouped ? el('span', { class: 'avatar-spacer' }) : avatar(m.sender, 'xs'),
      el('div', { class: 'msg-content' },
        grouped ? null : el('div', { class: 'msg-meta' },
          showName ? el('strong', {}, m.sender.displayName) : null,
          showName && m.sender.isAnon ? el('span', { class: 'tag' }, 'anon') : null,
          el('time', { datetime: new Date(m.createdAt).toISOString() }, fmtTime(m.createdAt))
        ),
        m.replyTo ? call('replyQuote', m) : null,
        el('div', { class: 'bubble-row' },
          bubbleNode(m),
          m.editedAt && !m.deleted
            ? el('span', { class: 'edited-tag', title: `Edited ${new Date(m.editedAt).toLocaleString()}` }, 'Edited')
            : null,
          m.deleted ? null : call('reactButton', m),
          m.deleted ? null : call('replyButton', m),
          m.deleted ? null : call('moreButton', m)
        ),
        m.deleted ? null : call('reactionBar', m)
      )
    )
  );
  return nodes;
}

// A message that is only 1–3 emoji is shown larger, like most chat apps do.
const EMOJI_ONLY_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u{1F3FB}-\u{1F3FF}‍️⃣\s])+$/u;
function isJumboEmoji(text) {
  if (!text || !EMOJI_ONLY_RE.test(text)) return false;
  const count = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text.replace(/\s/g, ''))].length;
  return count > 0 && count <= 3;
}

function bubbleNode(m) {
  if (m.deleted) {
    return el('div', { class: 'bubble deleted', title: new Date(m.createdAt).toLocaleString() },
      m.senderId === state.me.id ? 'You deleted this message' : 'This message was deleted');
  }
  const jumbo = !m.image && !m.audio && isJumboEmoji(m.body);
  const cls = ['bubble', m.image ? 'has-image' : '', m.image && !m.body ? 'image-only' : '', m.audio ? 'voice' : '', jumbo ? 'jumbo' : '']
    .filter(Boolean).join(' ');
  return el('div', { class: cls, title: new Date(m.createdAt).toLocaleString() },
    m.audio ? voiceNode(m) : null,
    m.image ? el('img', {
      class: 'msg-image',
      src: `/uploads/${encodeURIComponent(m.image)}`,
      alt: m.body ? 'Image' : `Image from ${m.sender.displayName}`,
      loading: 'lazy',
      onload: () => { if (stickToBottom) scrollToBottom(); },
      onclick: (e) => openLightbox(e.currentTarget.src),
    }) : null,
    m.body ? el('span', { class: 'msg-text' }, m.body) : null
  );
}

// The strip at the top of a chat: loads older messages (also triggered by scrolling up).
function olderStrip(key) {
  if (!state.hasMore.get(key)) {
    const list = state.histories.get(key);
    return list?.length >= 50 ? el('div', { class: 'history-start' }, 'This is the beginning of the conversation') : null;
  }
  return el('div', { class: 'load-older' },
    el('button', { type: 'button', class: 'btn secondary small', onclick: () => loadOlder() },
      loadingOlder === key ? 'Loading…' : 'Load older messages'));
}

function renderMessages({ keepScroll = false } = {}) {
  const key = convKey(state.active);
  const list = state.histories.get(key);
  const box = $('messages');
  if (!list) return box.replaceChildren(el('div', { class: 'placeholder' }, 'Loading messages…'));
  if (!list.length) {
    const info = convInfo(state.active);
    return box.replaceChildren(
      el('div', { class: 'placeholder' },
        convAvatar(state.active, 'xl'),
        el('strong', {}, info.title),
        el('span', {}, state.active.type === 'dm' ? `Say hi to ${info.title}!` : `Be the first to say something in ${info.title}.`)
      )
    );
  }
  // keep the same messages in view when older ones are added above them
  const fromBottom = box.scrollHeight - box.scrollTop;
  box.replaceChildren(olderStrip(key), ...list.flatMap((m, i) => messageNode(m, list[i - 1])));
  call('renderReceipts', box, state.active);
  if (keepScroll) box.scrollTop = box.scrollHeight - fromBottom;
  else scrollToBottom();
}

// Load the page of messages before the oldest one shown. Resolves to true if anything was added.
let loadingOlder = null; // convKey being loaded
function loadOlder() {
  const conv = state.active;
  if (!conv) return Promise.resolve(false);
  const key = convKey(conv);
  const list = state.histories.get(key);
  if (!list?.length || !state.hasMore.get(key) || loadingOlder) return Promise.resolve(false);
  loadingOlder = key;
  const strip = $('messages').querySelector('.load-older button');
  if (strip) strip.textContent = 'Loading…';
  return new Promise((resolve) => {
    socket.emit('olderMessages', { conv, before: list[0].id }, (res) => {
      loadingOlder = null;
      if (res?.error) { toast(res.error); return resolve(false); }
      // the list may have been replaced while waiting (e.g. reconnect)
      const current = state.histories.get(key);
      if (!current) return resolve(false);
      const known = new Set(current.map((m) => m.id));
      current.unshift(...res.messages.filter((m) => !known.has(m.id)));
      state.hasMore.set(key, res.hasMore);
      if (state.active && convKey(state.active) === key) renderMessages({ keepScroll: true });
      resolve(res.messages.length > 0);
    });
  });
}
window.loadOlder = loadOlder;

$('messages').addEventListener('scroll', () => {
  if ($('messages').scrollTop < 120 && state.active && state.hasMore.get(convKey(state.active))) loadOlder();
});

function renderTyping() {
  const box = $('typing');
  const map = state.active && state.typing.get(convKey(state.active));
  const names = map ? [...map.values()].map((t) => t.name) : [];
  if (!names.length) return (box.textContent = '');
  box.textContent =
    names.length === 1 ? `${names[0]} is typing…`
      : names.length === 2 ? `${names[0]} and ${names[1]} are typing…`
        : 'Several people are typing…';
}

// show: false loads the chat in the background without leaving the current view (used on start-up).
function openConv(conv, { show = true } = {}) {
  if (show && state.view !== 'chats') setView('chats');
  const key = convKey(conv);
  if (!state.active || convKey(state.active) !== key) call('cancelReply');
  state.active = conv;
  state.unread.delete(key);
  try { sessionStorage.setItem('textug:active', JSON.stringify(conv)); } catch {}
  renderHeader();
  renderLists();
  renderTyping();
  renderMessages();
  closeSidebar();
  if (show) $('input').focus();

  socket.emit('history', conv, (res) => {
    if (res?.error) return toast(res.error);
    state.histories.set(key, res.messages);
    state.hasMore.set(key, !!res.hasMore);
    call('setReads', key, res.reads);
    if (state.active && convKey(state.active) === key) {
      renderMessages();
      if (!document.hidden && state.view === 'chats') call('markRead', conv);
    }
  });
}

// ---------- socket ----------

const socket = io();

// "Reconnecting…" only appears if the connection stays down for a few seconds: phones and
// laptops drop it briefly all the time (switching apps, waking up, changing Wi-Fi).
let connBannerTimer = null;
function connectionLost(why) {
  console.warn('[TextUG] live connection lost:', why);
  $('conn-status').title = `Live updates paused (${why}). Trying again…`;
  if (!connBannerTimer && $('conn-status').hidden) connBannerTimer = setTimeout(() => { $('conn-status').hidden = false; }, 4000);
}
socket.on('connect_error', (err) => {
  if (err.message === 'unauthorized') { location.href = '/login'; return; }
  connectionLost(err.message);
});
socket.on('connect', () => {
  clearTimeout(connBannerTimer);
  connBannerTimer = null;
  $('conn-status').hidden = true;
});
socket.on('disconnect', (reason) => {
  // the server also disconnects us when you switch between your account and anonymous mode
  if (reason === 'io server disconnect') { if (!window.textugSwitching) location.href = '/login'; }
  else connectionLost(reason);
});

socket.on('init', (data) => {
  state.me = data.me;
  state.rooms = data.rooms;
  state.people = new Map(data.people.map((p) => [p.id, p]));
  state.groups = new Map((data.groups || []).map((g) => [g.id, g]));
  state.blocks = new Set(data.blocks || []);
  state.histories.clear();
  state.hasMore.clear();
  renderMe();

  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem('textug:active')); } catch {}
  const valid = (c) => c && (
    (c.type === 'room' && state.rooms.some((r) => r.id === c.id))
    || (c.type === 'group' && state.groups.has(c.id))
    || (c.type === 'dm' && state.people.has(c.id))
  );
  let savedView = null;
  try { savedView = sessionStorage.getItem('textug:view'); } catch {}
  const firstLoad = !state.loaded;
  state.loaded = true;
  if (firstLoad) setView(savedView || 'home');
  openConv(valid(state.active) ? state.active : valid(saved) ? saved : { type: 'room', id: state.rooms[0].id }, { show: state.view === 'chats' });
});

socket.on('people', (people) => {
  state.people = new Map(people.map((p) => [p.id, p]));
  renderLists();
  renderHeader();
});

// Online status comes from the realtime service: who has a tab open right now.
function setOnline(userId, online) {
  const p = state.people.get(userId);
  if (!p || p.online === online) return false;
  state.people.set(userId, { ...p, online, lastSeen: online ? null : Date.now() });
  return true;
}
socket.on('presence', ({ userId, online }) => {
  if (setOnline(userId, online)) { renderLists(); renderHeader(); }
});
socket.on('presence:sync', (onlineIds) => {
  if (!state.me) return;
  const ids = new Set(onlineIds);
  ids.add(state.me.id);
  let changed = false;
  for (const id of state.people.keys()) changed = setOnline(id, ids.has(id)) || changed;
  if (changed) { renderLists(); renderHeader(); }
});
// Someone opened TextUG (an anonymous identity may be new to your list).
socket.on('person', (p) => {
  state.people.set(p.id, { ...state.people.get(p.id), ...p });
  renderLists();
});

socket.on('me', (me) => {
  state.me = me;
  renderMe();
  renderLists();
});

// Someone changed name (e.g. went public): update their name on cached messages.
socket.on('userUpdated', (user) => {
  for (const list of state.histories.values()) {
    for (const m of list) {
      if (m.senderId === user.id) m.sender = { ...m.sender, displayName: user.displayName, isAnon: user.isAnon, avatar: user.avatar };
    }
  }
  if (state.people.has(user.id)) state.people.set(user.id, { ...state.people.get(user.id), ...user });
  renderLists();
  if (state.active) { renderHeader(); renderMessages(); }
  call('rerenderPopupMessages');
});

socket.on('room', (room) => {
  if (!state.rooms.some((r) => r.id === room.id)) state.rooms.push(room);
  renderLists();
});

socket.on('message', (m) => {
  const key = msgConvKey(m);
  const list = state.histories.get(key);
  if (list) list.push(m);

  // the sender stopped typing
  const t = state.typing.get(key)?.get(m.senderId);
  if (t) { clearTimeout(t.timer); state.typing.get(key).delete(m.senderId); renderTyping(); }
  // messages from people you blocked don't count as unread
  const hidden = m.senderId !== state.me.id && isBlocked(m.senderId);

  if (state.active && convKey(state.active) === key) {
    if (!list) return;
    const box = $('messages');
    const stick = isNearBottom() || m.senderId === state.me.id;
    if (list.length === 1) renderMessages();
    else box.append(...messageNode(m, list[list.length - 2]));
    call('renderReceipts', box, state.active);
    if (!document.hidden && state.view === 'chats') call('markRead', state.active);
    if (stick) scrollToBottom();
    if ((document.hidden || state.view !== 'chats') && m.senderId !== state.me.id && !hidden) {
      state.unread.set(key, (state.unread.get(key) || 0) + 1);
      renderLists();
    }
  } else if (m.senderId !== state.me.id && !hidden) {
    state.unread.set(key, (state.unread.get(key) || 0) + 1);
    renderLists();
  }
});

socket.on('typing', ({ conv, user }) => {
  if (user.id === state.me.id || isBlocked(user.id)) return;
  const key = convKey(conv);
  if (!state.typing.has(key)) state.typing.set(key, new Map());
  const map = state.typing.get(key);
  clearTimeout(map.get(user.id)?.timer);
  map.set(user.id, {
    name: user.displayName,
    timer: setTimeout(() => { map.delete(user.id); renderTyping(); }, 3500),
  });
  renderTyping();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.active) {
    state.unread.delete(convKey(state.active));
    renderLists();
    if (state.view === 'chats') call('markRead', state.active);
  }
});

// ---------- composer ----------

const input = $('input');
let lastTyping = 0;

function autoGrow() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}

input.addEventListener('input', () => {
  autoGrow();
  if (state.active && input.value.trim() && Date.now() - lastTyping > 2000) {
    lastTyping = Date.now();
    socket.emit('typing', state.active);
  }
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

let sending = false;

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = input.value.trim();
  const file = pendingFile;
  if ((!body && !file) || !state.active || sending) return;
  const conv = state.active;
  closeEmojiPicker();

  let image = null;
  if (file) {
    sending = true;
    $('composer').classList.add('busy');
    try {
      image = await uploadFile(file);
    } catch (err) {
      toast(err.message);
      return;
    } finally {
      sending = false;
      $('composer').classList.remove('busy');
    }
  }

  const replyTo = state.replyTo?.id ?? null;
  socket.emit('message', { conv, body, image, replyTo }, (res) => {
    if (res?.error) {
      toast(res.error);
      if (!input.value) { input.value = body; autoGrow(); }
    }
  });
  input.value = '';
  clearAttachment();
  call('cancelReply');
  lastTyping = 0;
  autoGrow();
  input.focus();
});

// The server accepts files up to 4 MB, so big photos are resized in the browser first.
const UPLOAD_LIMIT = 4 * 1024 * 1024;
async function shrinkImage(blob) {
  if (blob.size <= UPLOAD_LIMIT - 64 * 1024 || !/^image\/(jpeg|png|webp)$/.test(blob.type)) return blob;
  const img = await createImageBitmap(blob);
  let side = Math.min(2560, Math.max(img.width, img.height));
  for (let quality = 0.86; ; quality -= 0.08) {
    const scale = side / Math.max(img.width, img.height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', Math.max(quality, 0.5)));
    if (out && (out.size < UPLOAD_LIMIT - 64 * 1024 || side < 800)) return out;
    side = Math.round(side * 0.8);
  }
}

// Uploads an image or voice note and returns its server file name.
async function uploadFile(file) {
  const blob = await shrinkImage(file);
  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'application/octet-stream' },
    body: blob,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Upload failed. Please try again.');
  return data.name;
}

// ---------- voice notes: player ----------

const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 8 5.5z"/></svg>';
const PAUSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>';
const WAVE_BARS = 32;
let playingAudio = null;

const fmtDuration = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// A decorative waveform, stable per message.
function waveHeights(seed) {
  let x = seed * 9301 + 49297;
  return Array.from({ length: WAVE_BARS }, () => {
    x = (x * 9301 + 49297) % 233280;
    return 25 + Math.round((x / 233280) * 75);
  });
}

function voiceNode(m) {
  const audio = new Audio();
  audio.preload = 'none';
  audio.src = `/uploads/${encodeURIComponent(m.audio)}`;
  const totalMs = m.audioMs || 0;

  const btn = el('button', { type: 'button', class: 'vn-play', 'aria-label': 'Play voice note' });
  btn.innerHTML = PLAY_ICON;
  const bars = waveHeights(m.id).map((h) => el('span', { style: `height:${h}%` }));
  const wave = el('div', { class: 'vn-wave', role: 'slider', 'aria-label': 'Voice note position', tabindex: '0' }, bars);
  const time = el('span', { class: 'vn-time' }, fmtDuration(totalMs));

  const progress = (ratio) => {
    const n = Math.round(ratio * WAVE_BARS);
    bars.forEach((b, i) => b.classList.toggle('played', i < n));
  };
  const lengthSec = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : totalMs / 1000);

  audio.addEventListener('play', () => { btn.innerHTML = PAUSE_ICON; btn.setAttribute('aria-label', 'Pause voice note'); });
  audio.addEventListener('pause', () => { btn.innerHTML = PLAY_ICON; btn.setAttribute('aria-label', 'Play voice note'); });
  audio.addEventListener('timeupdate', () => {
    const len = lengthSec();
    progress(len ? Math.min(audio.currentTime / len, 1) : 0);
    time.textContent = fmtDuration(audio.currentTime * 1000);
  });
  audio.addEventListener('ended', () => { progress(0); time.textContent = fmtDuration(totalMs); });
  audio.addEventListener('error', () => toast('Could not play this voice note.'));

  btn.addEventListener('click', () => {
    if (audio.paused) {
      if (playingAudio && playingAudio !== audio) playingAudio.pause();
      playingAudio = audio;
      audio.play().catch(() => toast('Could not play this voice note.'));
    } else {
      audio.pause();
    }
  });
  wave.addEventListener('click', (e) => {
    const rect = wave.getBoundingClientRect();
    const ratio = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
    const len = lengthSec();
    if (!len) return;
    try { audio.currentTime = ratio * len; progress(ratio); } catch {}
  });

  return el('div', { class: 'voice-note' }, btn, wave, time);
}

// ---------- voice notes: recorder ----------

const MAX_RECORD_MS = 2 * 60 * 1000;
let recording = null;

async function startRecording() {
  if (recording || !state.active) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    return toast(window.isSecureContext
      ? 'Voice notes are not supported in this browser.'
      : 'Voice notes need a secure connection (https or localhost).');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return toast('Microphone access was blocked. Allow it in your browser to record voice notes.');
  }
  const mimeType = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm']
    .find((t) => MediaRecorder.isTypeSupported(t));
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const rec = { recorder, stream, chunks: [], start: Date.now(), conv: state.active, replyTo: state.replyTo?.id ?? null, send: false };
  recording = rec;

  recorder.addEventListener('dataavailable', (e) => { if (e.data.size) rec.chunks.push(e.data); });
  recorder.addEventListener('stop', () => finishRecording(rec));
  recorder.start(250);

  $('composer').classList.add('recording');
  $('rec-time').textContent = '0:00';
  rec.timer = setInterval(() => {
    const elapsed = Date.now() - rec.start;
    $('rec-time').textContent = fmtDuration(elapsed);
    if (elapsed >= MAX_RECORD_MS) stopRecording(true);
  }, 250);
}

function stopRecording(send) {
  const rec = recording;
  if (!rec) return;
  recording = null;
  rec.send = send;
  rec.duration = Date.now() - rec.start;
  clearInterval(rec.timer);
  $('composer').classList.remove('recording');
  if (rec.recorder.state !== 'inactive') rec.recorder.stop();
  rec.stream.getTracks().forEach((t) => t.stop());
}

async function finishRecording(rec) {
  if (!rec.send) return;
  if (rec.duration < 800) return toast('That voice note was too short.');
  const blob = new Blob(rec.chunks, { type: rec.recorder.mimeType || 'audio/webm' });
  $('composer').classList.add('busy');
  try {
    const audio = await uploadFile(blob);
    socket.emit('message', { conv: rec.conv, audio, audioMs: rec.duration, replyTo: rec.replyTo }, (res) => {
      if (res?.error) toast(res.error);
    });
    if (rec.replyTo && state.replyTo?.id === rec.replyTo) call('cancelReply');
  } catch (err) {
    toast(err.message);
  } finally {
    $('composer').classList.remove('busy');
  }
}

$('mic-btn').addEventListener('click', startRecording);
$('rec-send').addEventListener('click', () => stopRecording(true));
$('rec-cancel').addEventListener('click', () => stopRecording(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && recording) stopRecording(false); });

// ---------- image attachments ----------

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
let pendingFile = null;
let pendingUrl = null;

function formatBytes(n) {
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function attachFile(file) {
  if (!file) return;
  if (!IMAGE_TYPES.includes(file.type)) return toast('Only PNG, JPEG, GIF or WebP images can be sent.');
  if (file.size > MAX_IMAGE_BYTES) return toast(`That image is ${formatBytes(file.size)}. The limit is 5 MB.`);
  clearAttachment();
  pendingFile = file;
  pendingUrl = URL.createObjectURL(file);
  $('attachment-img').src = pendingUrl;
  $('attachment-name').textContent = file.name || 'Pasted image';
  $('attachment-size').textContent = formatBytes(file.size);
  $('attachment').hidden = false;
  input.focus();
}

function clearAttachment() {
  if (pendingUrl) URL.revokeObjectURL(pendingUrl);
  pendingFile = pendingUrl = null;
  $('attachment').hidden = true;
  $('attachment-img').removeAttribute('src');
  $('file-input').value = '';
}

$('attach-btn').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', (e) => attachFile(e.target.files[0]));
$('attachment-remove').addEventListener('click', clearAttachment);

input.addEventListener('paste', (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.kind === 'file' && i.type.startsWith('image/'));
  if (item) { e.preventDefault(); attachFile(item.getAsFile()); }
});

// drag & drop anywhere on the chat panel
const chatPanel = document.querySelector('.chat');
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
chatPanel.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; $('drop-hint').hidden = false; } });
chatPanel.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop-hint').hidden = true; } });
chatPanel.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
chatPanel.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('drop-hint').hidden = true;
  attachFile(e.dataTransfer.files[0]);
});

// ---------- image viewer ----------

const lightbox = $('lightbox');
function openLightbox(src) {
  $('lightbox-img').src = src;
  lightbox.showModal();
}
lightbox.addEventListener('click', () => lightbox.close());

// ---------- emoji picker ----------

const picker = $('emoji-picker');
const RECENT_KEY = 'textug:recent-emoji';
let emojiTab = 'recent';

function recentEmoji() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; }
}
function rememberEmoji(emoji) {
  const list = [emoji, ...recentEmoji().filter((x) => x !== emoji)].slice(0, 32);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch {}
}

function emojiCategories() {
  const recent = recentEmoji();
  return [
    ...(recent.length ? [{ id: 'recent', icon: '🕘', label: 'Recently used', emojis: recent }] : []),
    ...window.EMOJI_CATEGORIES,
  ];
}

function renderEmojiPicker() {
  const cats = emojiCategories();
  if (!cats.some((c) => c.id === emojiTab)) emojiTab = cats[0].id;
  const current = cats.find((c) => c.id === emojiTab);
  $('emoji-tabs').replaceChildren(...cats.map((c) =>
    el('button', {
      type: 'button', role: 'tab', class: `emoji-tab ${c.id === emojiTab ? 'active' : ''}`,
      title: c.label, 'aria-label': c.label, 'aria-selected': String(c.id === emojiTab),
      onclick: () => { emojiTab = c.id; renderEmojiPicker(); },
    }, c.icon)
  ));
  $('emoji-grid').replaceChildren(
    el('div', { class: 'emoji-label' }, current.label),
    ...current.emojis.map((emoji) =>
      el('button', { type: 'button', class: 'emoji', onclick: () => insertEmoji(emoji) }, emoji)
    )
  );
  $('emoji-grid').scrollTop = 0;
}

function insertEmoji(emoji) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.setRangeText(emoji, start, end, 'end');
  input.focus();
  autoGrow();
  rememberEmoji(emoji);
}

function openEmojiPicker() {
  renderEmojiPicker();
  picker.hidden = false;
  $('emoji-btn').setAttribute('aria-expanded', 'true');
}
function closeEmojiPicker() {
  picker.hidden = true;
  $('emoji-btn').setAttribute('aria-expanded', 'false');
}

$('emoji-btn').addEventListener('click', () => (picker.hidden ? openEmojiPicker() : closeEmojiPicker()));
document.addEventListener('click', (e) => {
  // composedPath() still includes elements that were re-rendered (e.g. a tab) during this click
  const path = e.composedPath();
  if (!picker.hidden && !path.includes(picker) && !path.includes($('emoji-btn'))) closeEmojiPicker();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !picker.hidden) closeEmojiPicker(); });

// ---------- rooms dialog ----------

const dialog = $('room-dialog');
$('new-room').addEventListener('click', () => {
  $('room-name').value = '';
  dialog.querySelector('.error').textContent = '';
  dialog.showModal();
});
$('room-cancel').addEventListener('click', () => dialog.close());
$('room-form').addEventListener('submit', (e) => {
  e.preventDefault();
  socket.emit('createRoom', $('room-name').value, (res) => {
    if (res?.error) return (dialog.querySelector('.error').textContent = res.error);
    dialog.close();
    if (!state.rooms.some((r) => r.id === res.room.id)) state.rooms.push(res.room);
    openConv({ type: 'room', id: res.room.id });
  });
});

// ---------- go public (anonymous -> account) ----------

const publicDialog = $('public-dialog');
const publicForm = $('public-form');

function openPublicDialog() {
  publicForm.reset();
  publicForm.querySelector('.error').textContent = '';
  $('public-display').placeholder = state.me.displayName;
  publicDialog.showModal();
}
$('public-cancel').addEventListener('click', () => publicDialog.close());

publicForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = publicForm.querySelector('.error');
  const button = publicForm.querySelector('button[type=submit]');
  const v = Object.fromEntries(new FormData(publicForm));
  errorEl.textContent = '';
  if (!/^[A-Za-z0-9_]{3,20}$/.test(v.username)) return (errorEl.textContent = 'Username must be 3–20 letters, numbers or underscores.');
  if (v.password.length < 8) return (errorEl.textContent = 'Password must be at least 8 characters.');
  if (v.password !== v.confirm) return (errorEl.textContent = 'Passwords do not match.');

  button.disabled = true;
  try {
    const res = await fetch('/api/go-public', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: v.username, password: v.password, displayName: v.displayName }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong.');
    state.me = data.user;
    renderMe();
    renderLists();
    renderHeader();
    publicDialog.close();
    toast(`You're public now. Sign in as @${data.user.username} next time.`);
  } catch (err) {
    errorEl.textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

// ---------- profile picture ----------

// Center-crop to a square and shrink, so every picture is small and looks the same shape.
async function squareJpeg(file, size = 320) {
  const img = await createImageBitmap(file);
  const side = Math.min(img.width, img.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
  img.close?.();
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not process that image.'))), 'image/jpeg', 0.88));
}

function pickAvatar() {
  closeMenu();
  $('avatar-file').click();
}

$('avatar-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (!IMAGE_TYPES.includes(file.type)) return toast('Please choose a PNG, JPEG, GIF or WebP image.');
  if (file.size > 20 * 1024 * 1024) return toast('That image is too big (max 20 MB before resizing).');
  toast('Updating your profile picture…');
  try {
    const name = await uploadFile(await squareJpeg(file));
    const res = await new Promise((resolve) => socket.emit('setAvatar', name, resolve));
    if (res?.error) throw new Error(res.error);
    state.me = res.user;
    renderMe();
    toast('Profile picture updated.');
  } catch (err) {
    toast(err.message || 'Could not update your profile picture.');
  }
});

function removeAvatar() {
  closeMenu();
  if (!confirm('Remove your profile picture?')) return;
  socket.emit('setAvatar', null, (res) => {
    if (res?.error) return toast(res.error);
    state.me = res.user;
    renderMe();
    toast('Profile picture removed.');
  });
}

// ---------- misc ----------

$('search').addEventListener('input', (e) => {
  state.filter = e.target.value.trim();
  if (state.view !== 'chats' && state.view !== 'friends') setView('chats');
  renderLists();
});

function openSidebar() { document.body.classList.add('sidebar-open'); }
function closeSidebar() { document.body.classList.remove('sidebar-open'); }
$('open-sidebar').addEventListener('click', openSidebar);
$('close-sidebar').addEventListener('click', closeSidebar);
$('backdrop').addEventListener('click', closeSidebar);

async function logout() {
  try { sessionStorage.removeItem('textug:active'); sessionStorage.setItem('textug:logged-out', '1'); } catch {}
  // Saved passwords: after logging out, the browser must ask before signing you in again.
  await navigator.credentials?.preventSilentAccess?.().catch(() => {});
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  location.href = '/login';
}
