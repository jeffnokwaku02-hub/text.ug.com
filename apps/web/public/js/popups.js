/* Pop-up chat dock (bottom right): small chat windows, minimized "chat heads" and a launcher
   listing everyone with their activity status. Desktop only; on phones chats open full screen.
   Uses helpers and state from chat.js (el, $, avatar, convAvatar, convKey, msgConvKey, messageNode,
   activeLabel, toast, socket, state, renderLists, openConv). */

const MAX_HEADS = 6;
const popups = new Map(); // convKey -> { conv, minimized, node, body, input, status }
let popupOrder = []; // convKeys, most recently used first

const dockEnabled = () => window.innerWidth > 760;
const maxOpenWindows = () => Math.max(1, Math.min(3, Math.floor((window.innerWidth - 100) / 340)));

const POPUP_ICONS = {
  expand: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3h7v7h-2V6.4l-5.3 5.3-1.4-1.4L17.6 5H14V3zM3 14h2v3.6l5.3-5.3 1.4 1.4L6.4 19H10v2H3v-7z"/></svg>',
  minimize: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 11h14v2H5z"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6.4 5 5.6 5.6L17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6l5.6-5.6L5 6.4z"/></svg>',
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 20.5 21 12 3 3.5 3 10l12 2-12 2z"/></svg>',
};
const iconButton = (icon, label, onclick, cls = 'pw-btn') => {
  const b = el('button', { type: 'button', class: cls, title: label, 'aria-label': label, onclick });
  b.innerHTML = POPUP_ICONS[icon];
  return b;
};

function convExists(conv) {
  if (conv.type === 'dm') return state.people.has(conv.id);
  if (conv.type === 'group') return state.groups.has(conv.id);
  return state.rooms.some((r) => r.id === conv.id);
}

function convTitle(conv) {
  if (conv.type === 'dm') return state.people.get(conv.id)?.displayName ?? 'Chat';
  if (conv.type === 'group') return state.groups.get(conv.id)?.name ?? 'Group';
  return `#${state.rooms.find((r) => r.id === conv.id)?.name ?? 'room'}`;
}

function convStatus(conv) {
  const typing = state.typing.get(convKey(conv));
  if (typing?.size) return 'typing…';
  if (conv.type === 'dm') return activeLabel(state.people.get(conv.id));
  if (conv.type === 'group') {
    const g = state.groups.get(conv.id);
    const n = g ? g.members.filter((m) => m.id !== state.me.id && state.people.get(m.id)?.online).length : 0;
    return n ? `${n} active now` : `${g?.members.length ?? 0} members`;
  }
  return 'Public room';
}

// ---------- open / minimize / close ----------

function openPopup(conv, { focus = true } = {}) {
  if (!dockEnabled()) return openConv(conv);
  const key = convKey(conv);
  let p = popups.get(key);
  if (!p) {
    p = createPopup(conv);
    popups.set(key, p);
    loadPopupHistory(p);
  }
  p.minimized = false;
  popupOrder = [key, ...popupOrder.filter((k) => k !== key)];
  // too many open windows: minimize the oldest into chat heads
  popupOrder.filter((k) => !popups.get(k).minimized).slice(maxOpenWindows()).forEach((k) => { popups.get(k).minimized = true; });
  // too many heads: drop the oldest entirely
  popupOrder.filter((k) => popups.get(k).minimized).slice(MAX_HEADS).forEach(closePopupKey);
  if (focus) clearUnread(key); // auto-opened windows stay "unread" until you look at them
  closeDockMenu();
  renderDock();
  if (focus) p.input.focus();
  scrollPopup(p);
}

function minimizePopup(key) {
  const p = popups.get(key);
  if (!p) return;
  p.minimized = true;
  renderDock();
}

function closePopupKey(key) {
  popups.delete(key);
  popupOrder = popupOrder.filter((k) => k !== key);
}
function closePopup(key) {
  closePopupKey(key);
  renderDock();
}

function clearUnread(key) {
  if (state.unread.delete(key)) renderLists();
}

// ---------- window ----------

function createPopup(conv) {
  const key = convKey(conv);
  const p = { conv, minimized: false };
  p.status = el('small', { class: 'pw-status' });
  p.title = el('strong', { class: 'pw-name' });
  p.avatar = el('span', { class: 'pw-avatar' });
  p.actions = el('div', { class: 'pw-actions' });
  p.body = el('div', { class: 'pw-body', 'aria-live': 'polite', 'data-conv-type': conv.type });
  p.input = el('textarea', { rows: '1', maxlength: '2000', placeholder: 'Aa', 'aria-label': `Message ${convTitle(conv)}` });

  // replying to a message inside this window
  p.replyTo = null;
  p.replyText = el('small', { class: 'pw-reply-text' });
  p.replyBar = el('div', { class: 'pw-reply', hidden: true },
    p.replyText,
    el('button', { type: 'button', class: 'pw-reply-x', 'aria-label': 'Cancel reply', onclick: () => { p.setReply(null); p.input.focus(); } }, '×'));
  p.setReply = (m) => {
    p.replyTo = m;
    p.replyBar.hidden = !m;
    if (m) {
      const who = m.senderId === state.me.id ? 'yourself' : nameOr(m.senderId, m.sender?.displayName);
      p.replyText.textContent = `Replying to ${who}: ${replySnippet(previewOf(m))}`;
      p.input.focus();
    }
  };

  let lastTyping = 0;
  const send = (text) => {
    const body = text.trim();
    if (!body) return;
    socket.emit('message', { conv, body, replyTo: p.replyTo?.id ?? null }, (res) => res?.error && toast(res.error));
    p.setReply(null);
  };
  p.input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && p.replyTo) { e.preventDefault(); e.stopPropagation(); p.setReply(null); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send(p.input.value);
      p.input.value = '';
      p.input.style.height = 'auto';
      lastTyping = 0;
      updateSendButton();
    }
  });
  p.input.addEventListener('input', () => {
    p.input.style.height = 'auto';
    p.input.style.height = `${Math.min(p.input.scrollHeight, 96)}px`;
    updateSendButton();
    if (p.input.value.trim() && Date.now() - lastTyping > 2000) {
      lastTyping = Date.now();
      socket.emit('typing', conv);
    }
  });
  p.input.addEventListener('focus', () => { clearUnread(key); markRead(conv); });

  // A 👍 quick-send button when the box is empty, a send button while typing.
  const sendBtn = el('button', { type: 'button', class: 'pw-send', 'aria-label': 'Send a thumbs up' });
  const updateSendButton = () => {
    const typing = !!p.input.value.trim();
    sendBtn.innerHTML = typing ? POPUP_ICONS.send : '<span aria-hidden="true">👍</span>';
    sendBtn.setAttribute('aria-label', typing ? 'Send' : 'Send a thumbs up');
  };
  sendBtn.addEventListener('click', () => {
    if (p.input.value.trim()) {
      send(p.input.value);
      p.input.value = '';
      p.input.style.height = 'auto';
    } else {
      send('👍');
    }
    updateSendButton();
    p.input.focus();
  });
  updateSendButton();

  p.node = el('section', { class: 'pw', 'aria-label': `Chat with ${convTitle(conv)}` },
    el('header', { class: 'pw-head' },
      el('button', { type: 'button', class: 'pw-who', title: 'Minimize', onclick: () => minimizePopup(key) },
        p.avatar,
        el('span', { class: 'pw-who-text' }, p.title, p.status)
      ),
      p.actions
    ),
    p.body,
    p.replyBar,
    el('div', { class: 'pw-composer' }, el('div', { class: 'pw-pill' }, p.input), sendBtn)
  );
  p.node.addEventListener('mousedown', () => clearUnread(key));
  buildPopupActions(p);
  return p;
}

function updatePopupHeader(p) {
  const key = convKey(p.conv);
  // swap the avatar only when it changes (e.g. online dot), not on every refresh
  const sig = `${convTitle(p.conv)}|${p.conv.type === 'dm' ? !!state.people.get(p.conv.id)?.online : ''}`;
  if (p.avatarSig !== sig) { p.avatarSig = sig; p.avatar.replaceChildren(convAvatar(p.conv, 'sm-md')); }
  p.title.textContent = convTitle(p.conv);
  p.status.textContent = convStatus(p.conv);
  p.status.classList.toggle('online', p.conv.type === 'dm' && !!state.people.get(p.conv.id)?.online);
  p.node.classList.toggle('unread', !!state.unread.get(key));
}

// Header buttons are built once per window (rebuilding them on every refresh could swallow clicks).
function buildPopupActions(p) {
  const key = convKey(p.conv);
  p.actions.replaceChildren(
    ...(p.conv.type === 'dm' && typeof callButtons === 'function' ? callButtons(p.conv.id) : []),
    iconButton('expand', 'Open in full view', () => { closePopup(key); openConv(p.conv); }),
    iconButton('minimize', 'Minimize', () => minimizePopup(key)),
    iconButton('close', 'Close chat', () => closePopup(key))
  );
  p.actions.querySelectorAll('.round-btn').forEach((b) => { b.className = 'pw-btn accent'; });
}

function loadPopupHistory(p) {
  const key = convKey(p.conv);
  if (state.histories.has(key)) return renderPopupMessages(p);
  p.body.replaceChildren(el('div', { class: 'pw-empty' }, 'Loading…'));
  socket.emit('history', p.conv, (res) => {
    if (res?.error) return p.body.replaceChildren(el('div', { class: 'pw-empty' }, res.error));
    if (!state.histories.has(key)) { state.histories.set(key, res.messages); state.hasMore.set(key, !!res.hasMore); }
    setReads(key, res.reads);
    renderPopupMessages(p);
    if (document.activeElement === p.input) markRead(p.conv);
  });
}

function renderPopupMessages(p) {
  const list = state.histories.get(convKey(p.conv)) || [];
  if (!list.length) {
    p.body.replaceChildren(el('div', { class: 'pw-empty' }, convAvatar(p.conv, 'lg'), el('span', {}, `Say hi to ${convTitle(p.conv)}!`)));
    return;
  }
  p.body.replaceChildren(...list.slice(-60).flatMap((m, i, arr) => messageNode(m, arr[i - 1], p.conv.type)));
  renderReceipts(p.body, p.conv);
  scrollPopup(p);
}

function refreshPopupReceipts(key) {
  const p = popups.get(key);
  if (p) renderReceipts(p.body, p.conv);
}

// The pop-up whose window is this element.
function popupForNode(node) {
  for (const p of popups.values()) if (p.node === node) return p;
  return null;
}

// Which conversation a pop-up's message list belongs to.
function popupConvFor(container) {
  for (const p of popups.values()) if (p.body === container) return p.conv;
  return null;
}

// e.g. after someone changes their profile picture
function rerenderPopupMessages() {
  for (const p of popups.values()) if (state.histories.has(convKey(p.conv))) renderPopupMessages(p);
}

function scrollPopup(p) {
  requestAnimationFrame(() => { p.body.scrollTop = p.body.scrollHeight; });
}

// ---------- dock layout ----------

// Only touch the DOM when the set or order of nodes really changed. Moving an element while
// the mouse button is down makes the browser drop the click, so we never re-insert needlessly.
function setChildrenIfChanged(container, nodes) {
  const current = [...container.children];
  if (current.length !== nodes.length || nodes.some((n, i) => n !== current[i])) container.replaceChildren(...nodes);
}

// A minimized chat: round avatar "head" with an unread badge. Built once, then updated.
function updateHead(p) {
  const key = convKey(p.conv);
  if (!p.headNode) {
    p.headBtn = el('button', { type: 'button', class: 'head-btn', onclick: () => openPopup(p.conv) });
    p.headNode = el('div', { class: 'head' },
      p.headBtn,
      el('button', { type: 'button', class: 'head-close', 'aria-label': `Close chat with ${convTitle(p.conv)}`, onclick: () => closePopup(key) }, '×')
    );
  }
  const unread = state.unread.get(key);
  p.headBtn.title = `${convTitle(p.conv)} · ${convStatus(p.conv)}`;
  p.headBtn.setAttribute('aria-label', `Open chat with ${convTitle(p.conv)}${unread ? `, ${unread} unread` : ''}`);
  const sig = `${convTitle(p.conv)}|${unread || 0}|${p.conv.type === 'dm' ? !!state.people.get(p.conv.id)?.online : ''}`;
  if (p.headSig === sig) return;
  p.headSig = sig;
  p.headBtn.replaceChildren(convAvatar(p.conv, 'lg'), unread ? el('span', { class: 'badge' }, unread > 99 ? '99+' : String(unread)) : null);
}

function renderDock() {
  if (!state.me) return;
  // drop chats that no longer exist (e.g. you left a group)
  for (const [key, p] of popups) if (!convExists(p.conv)) closePopupKey(key);

  const open = popupOrder.map((k) => popups.get(k)).filter((p) => !p.minimized);
  const heads = popupOrder.map((k) => popups.get(k)).filter((p) => p.minimized);

  open.forEach(updatePopupHeader);
  setChildrenIfChanged($('dock-windows'), open.map((p) => p.node));
  heads.forEach(updateHead);
  setChildrenIfChanged($('dock-heads'), heads.map((p) => p.headNode));

  const onlineCount = [...state.people.values()].filter((x) => x.online && x.id !== state.me.id).length;
  $('dock-online').hidden = !onlineCount;
  $('dock-online').textContent = String(onlineCount);
  if (!$('dock-menu').hidden) renderDockMenu();
}

// ---------- launcher: everyone + activity ----------

function renderDockMenu() {
  const f = $('dock-search').value.trim().toLowerCase();
  const people = [...state.people.values()]
    .filter((x) => x.id !== state.me.id)
    .filter((x) => !f || x.displayName.toLowerCase().includes(f) || (x.username || '').toLowerCase().includes(f))
    .sort((a, b) => b.online - a.online || (b.lastSeen || 0) - (a.lastSeen || 0) || a.displayName.localeCompare(b.displayName));
  const groups = [...state.groups.values()].filter((g) => !f || g.name.toLowerCase().includes(f));

  const row = (conv, name, status, online) => {
    const unread = state.unread.get(convKey(conv));
    return el('li', {},
      el('button', { type: 'button', class: 'dock-row', onclick: () => openPopup(conv) },
        convAvatar(conv, ''),
        el('span', { class: 'dock-row-text' },
          el('strong', {}, name),
          el('small', { class: online ? 'online' : '' }, status)
        ),
        unread ? el('span', { class: 'badge' }, String(unread)) : null
      )
    );
  };

  $('dock-list').replaceChildren(
    ...people.map((x) => row({ type: 'dm', id: x.id }, x.displayName, activeLabel(x), x.online)),
    ...groups.map((g) => row({ type: 'group', id: g.id }, g.name, convStatus({ type: 'group', id: g.id }), false)),
    people.length || groups.length ? null : el('li', { class: 'empty' }, f ? 'No one matches.' : 'No one else here yet.')
  );
}

function closeDockMenu() {
  $('dock-menu').hidden = true;
  $('dock-launcher').setAttribute('aria-expanded', 'false');
}
$('dock-launcher').addEventListener('click', () => {
  const opening = $('dock-menu').hidden;
  $('dock-menu').hidden = !opening;
  $('dock-launcher').setAttribute('aria-expanded', String(opening));
  if (opening) {
    $('dock-search').value = '';
    renderDockMenu();
    $('dock-search').focus();
  }
});
$('dock-search').addEventListener('input', renderDockMenu);
document.addEventListener('click', (e) => {
  const path = e.composedPath();
  if (!$('dock-menu').hidden && !path.includes($('dock-menu')) && !path.includes($('dock-launcher'))) closeDockMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDockMenu(); });

// ---------- live updates ----------

socket.on('init', () => {
  // histories were reset on (re)connect: reload open windows
  for (const p of popups.values()) loadPopupHistory(p);
  renderDock();
});

socket.on('message', (m) => {
  const key = msgConvKey(m);
  const conv = m.groupId != null ? { type: 'group', id: m.groupId }
    : m.roomId != null ? { type: 'room', id: m.roomId }
      : { type: 'dm', id: m.senderId === state.me.id ? m.recipientId : m.senderId };
  const mine = m.senderId === state.me.id;
  const viewingInMain = state.view === 'chats' && state.active && convKey(state.active) === key && !document.hidden;

  let p = popups.get(key);
  // New direct message you're not already looking at: pop it open, like Facebook does.
  if (!p && conv.type === 'dm' && !mine && !viewingInMain && dockEnabled() && !isBlocked(m.senderId)) {
    openPopup(conv, { focus: false });
    return;
  }
  if (!p) return;

  const list = state.histories.get(key);
  if (list && list[list.length - 1] === m) {
    const node = p.body;
    const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
    if (list.length === 1) renderPopupMessages(p);
    else node.append(...messageNode(m, list[list.length - 2], p.conv.type));
    renderReceipts(p.body, p.conv);
    if (nearBottom || mine) scrollPopup(p);
  }
  if (!p.minimized && document.activeElement === p.input) { clearUnread(key); markRead(p.conv); }
  renderDock();
});

socket.on('typing', () => setTimeout(renderDock, 0));
socket.on('groups', () => renderDock());
setInterval(renderDock, 30 * 1000); // keep "Active 5m ago" fresh
window.addEventListener('resize', () => {
  if (!dockEnabled()) {
    for (const p of popups.values()) p.minimized = true;
  }
  renderDock();
});
