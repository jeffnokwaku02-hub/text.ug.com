/* Safety: blocking and reporting people.
   - Block: no DMs, calls or friend requests either way, and their messages are hidden from you
     in rooms and groups. They aren't told.
   - Report: sends a report (optionally about one message) for whoever runs the server to review.
   Uses helpers and state from chat.js (el, $, avatar, toast, socket, state, renderLists,
   renderHeader, renderMessages, closeMenu) and rerenderPopupMessages from popups.js. */

const DOTS_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4z"/></svg>';

function nameFor(userId) {
  return state.people.get(userId)?.displayName ?? (typeof personName === 'function' ? personName(userId) : 'this person');
}

// ---------- block / unblock ----------

function setBlocked(userId, blocked) {
  return new Promise((resolve) => socket.emit('block', { userId, blocked }, resolve)).then((res) => {
    if (res?.error) toast(res.error);
    return res;
  });
}

async function confirmBlock(userId, name = nameFor(userId)) {
  if (!confirm(`Block ${name}?\n\nThey won't be able to message you, call you or send you friend requests, and you won't see their messages in rooms or groups. They won't be told.`)) return;
  const res = await setBlocked(userId, true);
  if (res?.ok) toast(`You blocked ${name}.`);
}

async function unblock(userId, name = nameFor(userId)) {
  const res = await setBlocked(userId, false);
  if (res?.ok) toast(`You unblocked ${name}.`);
}

socket.on('blocks', (ids) => {
  state.blocks = new Set(ids);
  renderLists();
  if (state.active) { renderHeader(); renderMessages({ keepScroll: true }); }
  call('rerenderPopupMessages');
  if (blockedDialog.open) renderBlockedList();
  if (state.me) renderMe();
});

// ---------- DM header: "⋯" menu with Report / Block ----------

const headMenu = el('div', { class: 'msg-menu', role: 'menu', hidden: true });
document.body.append(headMenu);

function renderSafetyActions() {
  const c = state.active;
  if (c?.type !== 'dm') return;
  const b = el('button', {
    type: 'button', class: 'round-btn', title: 'More options', 'aria-label': 'More options', 'aria-haspopup': 'menu',
    onclick: (e) => { e.stopPropagation(); openHeadMenu(c.id, e.currentTarget); },
  });
  b.innerHTML = DOTS_SVG;
  $('chat-actions').append(b);
}

function openHeadMenu(userId, anchor) {
  if (!headMenu.hidden) return closeHeadMenu();
  const name = nameFor(userId);
  const item = (label, onclick, cls = '') =>
    el('button', { type: 'button', role: 'menuitem', class: `msg-menu-item ${cls}`, onclick: () => { closeHeadMenu(); onclick(); } }, label);
  headMenu.replaceChildren(
    item([icon('flag'), `Report ${name}`], () => openReport(userId)),
    isBlocked(userId)
      ? item([icon('checkCircle'), `Unblock ${name}`], () => unblock(userId, name))
      : item([icon('block'), `Block ${name}`], () => confirmBlock(userId, name), 'danger')
  );
  headMenu.hidden = false;
  const r = anchor.getBoundingClientRect();
  headMenu.style.left = `${Math.min(Math.max(8, r.right - headMenu.offsetWidth), window.innerWidth - headMenu.offsetWidth - 8)}px`;
  headMenu.style.top = `${r.bottom + 6}px`;
  headMenu.querySelector('button')?.focus({ preventScroll: true });
}
function closeHeadMenu() { headMenu.hidden = true; }
document.addEventListener('click', (e) => { if (!headMenu.hidden && !e.composedPath().includes(headMenu)) closeHeadMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeHeadMenu(); });

// In a DM with someone you blocked, the composer is replaced by a notice.
function renderBlockedBar() {
  const c = state.active;
  const blocked = c?.type === 'dm' && isBlocked(c.id);
  $('blocked-bar').hidden = !blocked;
  $('composer').hidden = blocked;
  if (!blocked) return;
  call('cancelReply');
  const name = nameFor(c.id);
  $('blocked-bar').replaceChildren(
    el('span', {}, `You blocked ${name}. You can't message or call each other.`),
    el('button', { type: 'button', class: 'btn secondary small', onclick: () => unblock(c.id, name) }, 'Unblock')
  );
}

// ---------- report dialog ----------

const reportDialog = $('report-dialog');
const reportForm = $('report-form');
let reportTarget = null; // { userId, message }

function openReport(userId, message = null, nameHint = null) {
  reportTarget = { userId, message };
  const name = message?.sender?.displayName || nameHint || nameFor(userId);
  reportForm.reset();
  reportForm.querySelector('.error').textContent = '';
  $('report-title').textContent = message ? 'Report message' : `Report ${name}`;
  const snippet = message ? (message.body || (message.image ? 'Photo' : message.audio ? 'Voice note' : '')) : '';
  $('report-about').textContent = message
    ? `From ${name}: “${snippet.length > 120 ? `${snippet.slice(0, 120)}…` : snippet}”`
    : 'Your report is private. The person won’t know who reported them.';
  $('report-block-label').textContent = `Also block ${name}`;
  reportForm.elements.alsoBlock.checked = false;
  reportForm.elements.alsoBlock.closest('label').hidden = isBlocked(userId);
  reportDialog.showModal();
}

$('report-cancel').addEventListener('click', () => reportDialog.close());
reportForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const errorEl = reportForm.querySelector('.error');
  const reason = reportForm.elements.reason.value;
  if (!reason) return (errorEl.textContent = 'Pick what the problem is.');
  const { userId, message } = reportTarget;
  const alsoBlock = reportForm.elements.alsoBlock.checked && !isBlocked(userId);
  const button = reportForm.querySelector('button[type=submit]');
  button.disabled = true;
  socket.emit('report', { userId, messageId: message?.id ?? null, reason, details: reportForm.elements.details.value }, async (res) => {
    button.disabled = false;
    if (res?.error) return (errorEl.textContent = res.error);
    reportDialog.close();
    if (alsoBlock) await setBlocked(userId, true);
    toast(alsoBlock ? 'Thanks, your report was sent and they are blocked.' : 'Thanks, your report was sent.');
  });
});

// ---------- blocked people list (from the profile menu) ----------

const blockedDialog = $('blocked-dialog');

function blockedMenuItem() {
  const n = state.blocks.size;
  return el('button', { type: 'button', class: 'menu-item', role: 'menuitem', onclick: () => { closeMenu(); openBlockedDialog(); } },
    el('span', { class: 'menu-icon' }, icon('block')),
    el('span', {}, n ? `Blocked people (${n})` : 'Blocked people'));
}

function renderBlockedList() {
  const ids = [...state.blocks];
  $('blocked-list').replaceChildren(
    ...ids.map((id) => {
      const p = state.people.get(id) || { id, displayName: nameFor(id) };
      return el('li', { class: 'blocked-row' },
        avatar(p),
        el('span', { class: 'blocked-name' }, p.displayName),
        el('button', { type: 'button', class: 'btn secondary small', onclick: () => unblock(id, p.displayName) }, 'Unblock'));
    }),
    ids.length ? null : el('li', { class: 'empty' }, 'You haven’t blocked anyone.')
  );
}

function openBlockedDialog() {
  renderBlockedList();
  blockedDialog.showModal();
}
$('blocked-close').addEventListener('click', () => blockedDialog.close());
