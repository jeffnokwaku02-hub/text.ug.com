/* Read receipts ("Sent" / "Seen") and editing or deleting your own messages.
   Uses helpers and state from chat.js (el, $, avatar, convKey, messageNode, toast, socket, state). */

// ---------- read receipts ----------

const reads = new Map(); // convKey -> Map(userId -> newest message id they've seen)
const reported = new Map(); // convKey -> newest message id we've told the server we saw

function setReads(key, list) {
  const map = reads.get(key) || new Map();
  for (const r of list || []) if (r.messageId > (map.get(r.userId) || 0)) map.set(r.userId, r.messageId);
  reads.set(key, map);
}

// Tell the others you've seen everything up to the newest message (DMs and groups only).
function markRead(conv) {
  if (!conv || conv.type === 'room' || !state.me) return;
  const key = convKey(conv);
  const list = state.histories.get(key);
  const newest = list?.[list.length - 1];
  if (!newest || (reported.get(key) || 0) >= newest.id) return;
  reported.set(key, newest.id);
  socket.emit('read', { conv, messageId: newest.id });
}

socket.on('read', ({ conv, userId, messageId }) => {
  if (userId === state.me.id) return;
  const key = convKey(conv);
  setReads(key, [{ userId, messageId }]);
  if (state.active && convKey(state.active) === key) renderReceipts($('messages'), state.active);
  call('refreshPopupReceipts', key);
});

socket.on('init', () => reported.clear());

function personFor(id, conv) {
  const p = state.people.get(id);
  if (p) return p;
  const member = conv.type === 'group' ? state.groups.get(conv.id)?.members.find((m) => m.id === id) : null;
  return member || { id, displayName: 'Someone' };
}

function attachReceipt(container, messageId, node) {
  const msgEl = container.querySelector(`.msg[data-mid="${messageId}"]`);
  msgEl?.querySelector('.msg-content')?.append(node);
}

// Draw receipts under the right messages in a message list (main view or a pop-up).
function renderReceipts(container, conv) {
  container.querySelectorAll('.receipts').forEach((n) => n.remove());
  if (!conv || conv.type === 'room' || !state.me) return;
  const key = convKey(conv);
  const list = (state.histories.get(key) || []).filter((m) => !m.system);
  if (!list.length) return;
  const seenUpTo = reads.get(key) || new Map();

  if (conv.type === 'dm') {
    // Only under your newest message, and only if it's the latest thing in the chat.
    const last = list[list.length - 1];
    if (last.senderId !== state.me.id) return;
    const other = personFor(conv.id, conv);
    const seen = (seenUpTo.get(conv.id) || 0) >= last.id;
    attachReceipt(container, last.id, seen
      ? el('div', { class: 'receipts seen', title: `Seen by ${other.displayName}` }, avatar(other, 'tiny'), el('span', {}, 'Seen'))
      : el('div', { class: 'receipts', title: 'Delivered' }, 'Sent'));
    return;
  }

  // Groups: each person's tiny avatar sits under the newest message they've seen.
  const atMessage = new Map(); // messageId -> [userIds]
  for (const [uid, upTo] of seenUpTo) {
    if (uid === state.me.id || !state.groups.get(conv.id)?.members.some((m) => m.id === uid)) continue;
    let target = null;
    for (let i = list.length - 1; i >= 0; i--) if (list[i].id <= upTo) { target = list[i]; break; }
    if (!target || target.senderId === uid) continue; // no need to say you've seen your own message
    atMessage.set(target.id, [...(atMessage.get(target.id) || []), uid]);
  }
  for (const [mid, uids] of atMessage) {
    const people = uids.map((u) => personFor(u, conv));
    attachReceipt(container, mid, el('div', { class: 'receipts group', title: `Seen by ${people.map((p) => p.displayName).join(', ')}` },
      ...people.slice(0, 6).map((p) => avatar(p, 'tiny')),
      people.length > 6 ? el('span', { class: 'receipts-more' }, `+${people.length - 6}`) : null));
  }
}

// ---------- edit & delete ----------

const DOTS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4z"/></svg>';

// "⋯" button next to a message: edit/delete your own, report/block someone else's.
function moreButton(m) {
  if (m.system || m.deleted || !m.id) return null;
  const b = el('button', {
    type: 'button', class: 'react-btn more-btn', title: 'More', 'aria-label': 'More options for this message', 'aria-haspopup': 'menu',
    onclick: (e) => { e.stopPropagation(); openMessageMenu(m, e.currentTarget); },
  });
  b.innerHTML = DOTS_ICON;
  return b;
}

const msgMenu = el('div', { class: 'msg-menu', role: 'menu', hidden: true });
document.body.append(msgMenu);
let msgMenuFor = null;

function openMessageMenu(m, anchor) {
  if (msgMenuFor === m && !msgMenu.hidden) return closeMessageMenu();
  msgMenuFor = m;
  const item = (label, onclick, cls = '') =>
    el('button', { type: 'button', role: 'menuitem', class: `msg-menu-item ${cls}`, onclick: () => { closeMessageMenu(); onclick(); } }, label);
  const msgEl = anchor.closest('.msg');
  msgMenu.replaceChildren(
    item([icon('reply'), 'Reply'], () => startReply(m, anchor)),
    ...(m.senderId === state.me.id
      ? [
        m.audio ? null : item([icon('edit'), 'Edit'], () => startEdit(m, msgEl)),
        item([icon('trash'), 'Delete for everyone'], () => deleteMessage(m), 'danger'),
      ]
      : [
        item([icon('flag'), 'Report message'], () => openReport(m.senderId, m)),
        item([icon('block'), `Block ${m.sender.displayName}`], () => confirmBlock(m.senderId, m.sender.displayName), 'danger'),
      ])
  );
  msgMenu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = msgMenu.offsetWidth;
  const h = msgMenu.offsetHeight;
  msgMenu.style.left = `${Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8)}px`;
  msgMenu.style.top = `${r.top - h - 6 < 8 ? r.bottom + 6 : r.top - h - 6}px`;
  msgMenu.querySelector('button')?.focus({ preventScroll: true });
}

function closeMessageMenu() {
  msgMenu.hidden = true;
  msgMenuFor = null;
}
document.addEventListener('click', (e) => { if (!msgMenu.hidden && !e.composedPath().includes(msgMenu)) closeMessageMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMessageMenu(); });
document.addEventListener('scroll', closeMessageMenu, true);

function deleteMessage(m) {
  if (!confirm('Delete this message for everyone? This can’t be undone.')) return;
  socket.emit('deleteMessage', m.id, (res) => res?.error && toast(res.error));
}

// Edit in place: the bubble turns into a text box. Enter saves, Esc cancels.
function startEdit(m, msgEl) {
  const bubble = msgEl?.querySelector('.bubble');
  if (!bubble) return;
  const box = el('textarea', { class: 'edit-input', rows: '1', maxlength: '2000', 'aria-label': 'Edit message' });
  box.value = m.body;
  const cancel = () => replaceMessageNodes(m);
  const save = () => {
    const body = box.value.trim();
    if (body === m.body) return cancel();
    if (!body && !m.image) return toast('A message can’t be empty. Delete it instead.');
    saveBtn.disabled = true;
    socket.emit('editMessage', { messageId: m.id, body }, (res) => {
      saveBtn.disabled = false;
      if (res?.error) return toast(res.error);
      cancel(); // the server's update re-renders it with the new text
    });
  };
  const saveBtn = el('button', { type: 'button', class: 'btn primary small', onclick: save }, 'Save');
  const editor = el('div', { class: 'edit-box' },
    box,
    el('div', { class: 'edit-actions' },
      el('small', {}, 'Enter to save · Esc to cancel'),
      el('button', { type: 'button', class: 'btn secondary small', onclick: cancel }, 'Cancel'),
      saveBtn)
  );
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); save(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
  });
  box.addEventListener('input', () => { box.style.height = 'auto'; box.style.height = `${Math.min(box.scrollHeight, 160)}px`; });
  bubble.closest('.bubble-row').replaceWith(editor);
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
  box.dispatchEvent(new Event('input'));
}

// Re-draw every copy of a message (main view and pop-ups) from its current data.
function replaceMessageNodes(m) {
  let list = null;
  for (const l of state.histories.values()) if (l.includes(m)) { list = l; break; }
  const prev = list ? list[list.indexOf(m) - 1] : undefined;
  document.querySelectorAll(`.msg[data-mid="${m.id}"]`).forEach((node) => {
    const container = node.parentElement;
    const type = container.dataset.convType || state.active?.type;
    const fresh = messageNode(m, prev, type).find((n) => n.classList?.contains('msg'));
    if (fresh) node.replaceWith(fresh);
    const conv = container.id === 'messages' ? state.active : call('popupConvFor', container);
    if (conv) renderReceipts(container, conv);
  });
}

socket.on('messageUpdated', (msg) => {
  let m = null;
  for (const list of state.histories.values()) {
    m = list.find((x) => x.id === msg.id);
    if (m) break;
  }
  if (!m) return;
  Object.assign(m, msg);
  replaceMessageNodes(m);
});
