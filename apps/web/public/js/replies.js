/* Replying to a specific message: the reply button, the quote shown above a reply, the
   "Replying to …" bar above the composer, and jumping to the original message.
   Uses helpers and state from chat.js (el, $, toast, socket, state, convKey, loadOlder) and
   personName/findMessage from reactions.js. */

const REPLY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 8V4l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z"/></svg>';

// What a quoted message looks like in one line.
function replySnippet(q) {
  if (!q || q.deleted) return 'Original message was deleted';
  if (q.body) return q.body.length > 120 ? `${q.body.slice(0, 120)}…` : q.body;
  if (q.image) return '📷 Photo';
  if (q.audio) return '🎤 Voice note';
  return 'Message';
}
const previewOf = (m) => ({
  id: m.id, senderId: m.senderId, senderName: m.sender?.displayName ?? '', body: m.body || '',
  image: !!m.image, audio: !!m.audio, deleted: !!m.deleted,
});
// Live name (people can change their name), falling back to the name stored with the message.
function nameOr(id, fallback) {
  const live = personName(id);
  return live === 'Someone' ? fallback || 'Someone' : live;
}
const quotedName = (q) => (q.senderId == null ? 'someone' : q.senderId === state.me.id ? 'you' : nameOr(q.senderId, q.senderName));

// ---------- the reply button next to a message ----------

function replyButton(m) {
  if (m.system || !m.id || m.deleted) return null;
  const b = el('button', {
    type: 'button', class: 'react-btn reply-btn', title: 'Reply', 'aria-label': 'Reply to this message',
    onclick: (e) => { e.stopPropagation(); startReply(m, e.currentTarget); },
  });
  b.innerHTML = REPLY_ICON;
  return b;
}

// Reply from the main view or from a pop-up chat window, whichever the button is in.
function startReply(m, fromNode) {
  const popupNode = fromNode?.closest?.('.pw');
  if (popupNode && typeof popupForNode === 'function') {
    const p = popupForNode(popupNode);
    if (p) return p.setReply(m);
  }
  state.replyTo = m;
  renderReplyBar();
  $('input').focus();
}

function cancelReply() {
  if (!state.replyTo) return;
  state.replyTo = null;
  renderReplyBar();
}

function renderReplyBar() {
  const m = state.replyTo;
  $('reply-bar').hidden = !m;
  if (!m) return;
  const who = m.senderId === state.me.id ? 'yourself' : nameOr(m.senderId, m.sender?.displayName);
  $('reply-bar-title').textContent = `Replying to ${who}`;
  $('reply-bar-snippet').textContent = replySnippet(previewOf(m));
}

$('reply-cancel').addEventListener('click', () => { cancelReply(); $('input').focus(); });
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.replyTo) { e.preventDefault(); cancelReply(); }
});

// ---------- the quote above a reply ----------

function replyQuote(m) {
  const q = m.replyTo;
  if (!q) return null;
  const mine = m.senderId === state.me.id;
  const author = mine ? 'You' : nameOr(m.senderId, m.sender?.displayName);
  const label = q.senderId === m.senderId
    ? (mine ? 'You replied to yourself' : `${author} replied to their own message`)
    : `${author} replied to ${quotedName(q)}`;
  return el('div', { class: 'reply-quote-wrap' },
    el('span', { class: 'reply-label' }, label),
    el('button', {
      type: 'button', class: `reply-quote ${q.deleted ? 'deleted' : ''}`,
      title: q.deleted ? '' : 'Show the original message',
      onclick: (e) => { if (!q.deleted) jumpToMessage(q.id, e.currentTarget.closest('.messages, .pw-body')); },
    }, replySnippet(q))
  );
}

// Scroll to a message and flash it. In the main view, loads older pages until it's found.
async function jumpToMessage(id, container) {
  const find = () => container?.querySelector(`.msg[data-mid="${id}"]`);
  let node = find();
  if (!node && container?.id === 'messages') {
    for (let i = 0; i < 20 && !node; i++) {
      if (!(await loadOlder())) break;
      node = find();
    }
  }
  if (!node) return toast(container?.id === 'messages' ? 'Couldn’t find the original message.' : 'Open the chat in full view to see the original message.');
  node.scrollIntoView({ block: 'center', behavior: 'smooth' });
  node.classList.remove('flash');
  void node.offsetWidth; // restart the animation
  node.classList.add('flash');
}

// ---------- keep quotes up to date ----------

// When a quoted message is edited or deleted, refresh the replies that quote it.
socket.on('messageUpdated', (msg) => {
  if (state.replyTo?.id === msg.id && msg.deleted) cancelReply();
  for (const list of state.histories.values()) {
    for (const m of list) {
      if (m.replyTo?.id !== msg.id) continue;
      m.replyTo = msg.deleted
        ? { ...m.replyTo, body: '', image: false, audio: false, deleted: true }
        : { ...m.replyTo, body: (msg.body || '').slice(0, 140) };
      replaceMessageNodes(m);
    }
  }
});

socket.on('init', () => cancelReply());
