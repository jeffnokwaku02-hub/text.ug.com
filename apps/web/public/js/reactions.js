/* Message reactions: one per person per message, from a fixed set (like Facebook/Messenger).
   Uses helpers and state from chat.js (el, $, toast, socket, state). */

const REACTION_SET = ['👍', '❤️', '😂', '😮', '😢', '😡'];
const SMILE_PLUS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 2a9 9 0 0 1 8.9 7.6h-2.05A7 7 0 1 0 13.4 17.6v2.05A9 9 0 1 1 11 2zM7.5 8a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm7 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zM6.8 13h8.4a4.5 4.5 0 0 1-8.4 0zM19 13h2v3h3v2h-3v3h-2v-3h-3v-2h3v-3z"/></svg>';

const myReaction = (m) => m.reactions?.find((r) => r.userId === state.me.id)?.emoji ?? null;

function personName(id) {
  if (id === state.me.id) return 'You';
  const p = state.people.get(id);
  if (p) return p.displayName;
  for (const g of state.groups.values()) {
    const member = g.members.find((x) => x.id === id);
    if (member) return member.displayName;
  }
  return 'Someone';
}

function findMessage(id) {
  for (const list of state.histories.values()) {
    const m = list.find((x) => x.id === id);
    if (m) return m;
  }
  return null;
}

function sendReaction(m, emoji) {
  socket.emit('react', { messageId: m.id, emoji }, (res) => res?.error && toast(res.error));
}

// The small smiley that appears next to a message on hover.
function reactButton(m) {
  if (m.system || !m.id) return null;
  const b = el('button', {
    type: 'button', class: 'react-btn', title: 'React', 'aria-label': 'React to this message', 'aria-haspopup': 'true',
    onclick: (e) => { e.stopPropagation(); openReactPicker(m, e.currentTarget); },
  });
  b.innerHTML = SMILE_PLUS;
  return b;
}

// The reaction chips under a message: "❤️ 2  😂".
function reactionBar(m) {
  if (m.system) return null;
  const bar = el('div', { class: 'reactions', 'data-rid': m.id });
  fillReactionBar(bar, m);
  return bar;
}

function fillReactionBar(bar, m) {
  const groups = new Map();
  for (const r of m.reactions || []) groups.set(r.emoji, [...(groups.get(r.emoji) || []), r.userId]);
  bar.hidden = !groups.size;
  const mine = myReaction(m);
  bar.replaceChildren(...[...groups].map(([emoji, ids]) => {
    const names = ids.map(personName);
    return el('button', {
      type: 'button', class: `rchip ${emoji === mine ? 'mine' : ''}`,
      title: `${names.join(', ')} reacted ${emoji}`,
      'aria-label': `${emoji} ${ids.length}: ${names.join(', ')}. ${emoji === mine ? 'Click to remove yours' : 'Click to react the same'}`,
      onclick: () => sendReaction(m, emoji === mine ? null : emoji),
    }, el('span', { class: 'rchip-emoji' }, emoji), ids.length > 1 ? el('span', { class: 'rchip-count' }, String(ids.length)) : null);
  }));
}

socket.on('reaction', ({ messageId, reactions }) => {
  const m = findMessage(messageId);
  if (m) m.reactions = reactions;
  const msg = m || { id: messageId, reactions };
  document.querySelectorAll(`.reactions[data-rid="${messageId}"]`).forEach((bar) => fillReactionBar(bar, msg));
});

// ---------- picker ----------

const reactPicker = el('div', { class: 'react-picker', role: 'menu', 'aria-label': 'Reactions', hidden: true });
document.body.append(reactPicker);
let pickerFor = null;

function openReactPicker(m, anchor) {
  if (pickerFor === m && !reactPicker.hidden) return closeReactPicker();
  pickerFor = m;
  const mine = myReaction(m);
  reactPicker.replaceChildren(...REACTION_SET.map((emoji) =>
    el('button', {
      type: 'button', role: 'menuitem', class: `rp-emoji ${emoji === mine ? 'active' : ''}`,
      'aria-label': emoji === mine ? `Remove ${emoji}` : `React ${emoji}`,
      onclick: () => { sendReaction(m, emoji === mine ? null : emoji); closeReactPicker(); },
    }, emoji)
  ));
  reactPicker.hidden = false;
  // position above the button, kept on screen
  const r = anchor.getBoundingClientRect();
  const w = reactPicker.offsetWidth;
  const h = reactPicker.offsetHeight;
  const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
  const top = r.top - h - 8 < 8 ? r.bottom + 8 : r.top - h - 8;
  reactPicker.style.left = `${left}px`;
  reactPicker.style.top = `${top}px`;
  reactPicker.querySelector('button')?.focus({ preventScroll: true });
}

function closeReactPicker() {
  reactPicker.hidden = true;
  pickerFor = null;
}

document.addEventListener('click', (e) => {
  if (!reactPicker.hidden && !e.composedPath().includes(reactPicker)) closeReactPicker();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeReactPicker(); });
document.addEventListener('scroll', closeReactPicker, true);
window.addEventListener('resize', closeReactPicker);
