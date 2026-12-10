/* Friends: requests, the Friends page (cards), the header button in DMs and the Contacts rail.
   Uses helpers and state from chat.js (el, $, avatar, colorFor, initials, toast, socket, state,
   renderLists, renderHeader, openConv, openPublicDialog). */

let friendsTab = 'all';

function friendAction(action, userId) {
  return new Promise((resolve) => socket.emit('friend', { action, userId }, resolve)).then((res) => {
    if (res?.needsAccount) openPublicDialog();
    else if (res?.error) toast(res.error);
    return res;
  });
}

function setFriends(list) {
  state.friends = new Map((list || []).map((f) => [f.userId, f.status]));
  renderLists();
  renderHeader();
}

socket.on('init', (d) => setFriends(d.friends));
socket.on('friends', setFriends);
socket.on('me', () => { renderHeader(); renderFriendsPage(); });
socket.on('friendNotice', ({ type, from }) => {
  toast(type === 'request'
    ? `${from.displayName} sent you a friend request.`
    : `${from.displayName} accepted your friend request. You're friends now!`);
});

const peopleWith = (status) =>
  [...state.friends].filter(([, s]) => s === status).map(([id]) => state.people.get(id)).filter(Boolean);

function matchesFilter(p) {
  const f = state.filter.toLowerCase();
  return !f || p.displayName.toLowerCase().includes(f) || (p.username || '').toLowerCase().includes(f);
}

// ---------- header button in a DM ----------

function renderFriendActions() {
  const box = $('chat-actions');
  const c = state.active;
  const p = c?.type === 'dm' ? state.people.get(c.id) : null;
  if (!p || p.isAnon || !state.me) return box.replaceChildren();

  const button = (label, cls, onclick, title) =>
    el('button', { type: 'button', class: `btn small ${cls}`, title, onclick }, label);
  const act = (action) => async (e) => {
    e.currentTarget.disabled = true;
    await friendAction(action, p.id);
    renderHeader();
  };

  const status = state.friends.get(p.id);
  let nodes;
  if (state.me.isAnon) {
    nodes = [button('+ Add friend', 'soft', openPublicDialog, 'Create an account to add friends')];
  } else if (status === 'friends') {
    nodes = [button('✓ Friends', 'secondary friends-btn', async (e) => {
      if (!confirm(`Remove ${p.displayName} from your friends?`)) return;
      await act('remove')(e);
    }, 'Click to unfriend')];
  } else if (status === 'outgoing') {
    nodes = [button('Cancel request', 'secondary', act('cancel'), 'Cancel friend request')];
  } else if (status === 'incoming') {
    nodes = [button('Confirm', 'primary', act('accept'), 'Accept friend request'), button('Delete', 'secondary', act('decline'), 'Decline friend request')];
  } else {
    nodes = [button('+ Add friend', 'soft', act('request'), `Send ${p.displayName} a friend request`)];
  }
  box.replaceChildren(...nodes);
}

// ---------- Friends page ----------

const FRIEND_TABS = {
  all: { title: 'All friends', empty: 'No friends yet. Check “People you may know” to add some.' },
  requests: { title: 'Friend requests', empty: 'No pending friend requests.' },
  sent: { title: 'Sent requests', empty: 'You have no pending sent requests.' },
  suggestions: { title: 'People you may know', empty: 'No one new to suggest right now.' },
};

function friendCard(p, buttons, note) {
  return el('article', { class: 'fcard' },
    el('button', { type: 'button', class: 'fcard-pic', style: `background:${colorFor(p.id)}`, title: `Message ${p.displayName}`, onclick: () => openConv({ type: 'dm', id: p.id }) },
      avatarPic(p) ? el('img', { src: picUrl(avatarPic(p)), alt: '', loading: 'lazy' }) : el('span', {}, initials(p.displayName)),
      p.online ? el('span', { class: 'fcard-online', title: 'Active now' }) : null
    ),
    el('div', { class: 'fcard-body' },
      el('strong', {}, p.displayName),
      el('small', {}, note || [p.username ? `@${p.username}` : null, activeLabel(p)].filter(Boolean).join(' · ') || ' '),
      el('div', { class: 'fcard-actions' }, buttons)
    )
  );
}

function cardButton(label, cls, onclick) {
  return el('button', { type: 'button', class: `btn ${cls}`, onclick: async (e) => {
    e.currentTarget.disabled = true;
    await onclick();
    renderFriendsPage();
  } }, label);
}

function renderFriendsPage() {
  if (!state.me) return;
  const incoming = peopleWith('incoming');
  const outgoing = peopleWith('outgoing');
  const friends = peopleWith('friends');

  // counts & badges
  $('fcount-all').textContent = friends.length ? String(friends.length) : '';
  $('fcount-sent').textContent = outgoing.length ? String(outgoing.length) : '';
  $('fcount-requests').hidden = !incoming.length;
  $('fcount-requests').textContent = String(incoming.length);
  $('friends-badge').hidden = !incoming.length;
  $('friends-badge').textContent = String(incoming.length);

  document.querySelectorAll('.fnav').forEach((b) => b.classList.toggle('active', b.dataset.ftab === friendsTab));
  if (state.view !== 'friends') return;

  $('friends-title').textContent = FRIEND_TABS[friendsTab].title;
  $('friends-banner').replaceChildren(
    state.me.isAnon
      ? el('div', { class: 'banner' },
        el('span', {}, 'You’re anonymous, so you can’t add friends yet. Create an account to keep friends across visits.'),
        el('button', { type: 'button', class: 'btn primary small', onclick: openPublicDialog }, 'Go public'))
      : null
  );

  const message = (p) => cardButton('Message', 'secondary', () => openConv({ type: 'dm', id: p.id }));
  let cards = [];
  if (friendsTab === 'all') {
    cards = friends.filter(matchesFilter).map((p) => friendCard(p, [
      message(p),
      cardButton('Unfriend', 'secondary', async () => {
        if (confirm(`Remove ${p.displayName} from your friends?`)) await friendAction('remove', p.id);
      }),
    ]));
  } else if (friendsTab === 'requests') {
    cards = incoming.filter(matchesFilter).map((p) => friendCard(p, [
      cardButton('Confirm', 'primary', () => friendAction('accept', p.id)),
      cardButton('Delete', 'secondary', () => friendAction('decline', p.id)),
    ], 'Sent you a friend request'));
  } else if (friendsTab === 'sent') {
    cards = outgoing.filter(matchesFilter).map((p) => friendCard(p, [
      cardButton('Cancel request', 'secondary', () => friendAction('cancel', p.id)),
    ], 'Request sent'));
  } else {
    const suggestions = [...state.people.values()]
      .filter((p) => p.id !== state.me.id && !p.isAnon && !state.friends.has(p.id) && matchesFilter(p))
      .sort((a, b) => b.online - a.online || a.displayName.localeCompare(b.displayName));
    cards = suggestions.map((p) => friendCard(p, [
      cardButton('Add friend', 'soft', () => friendAction('request', p.id)),
      message(p),
    ]));
  }

  $('friend-grid').replaceChildren(
    ...cards,
    cards.length ? null : el('div', { class: 'friends-empty' }, state.filter ? 'No one matches your search.' : FRIEND_TABS[friendsTab].empty)
  );
}

document.querySelectorAll('.fnav').forEach((b) => b.addEventListener('click', () => {
  friendsTab = b.dataset.ftab;
  renderFriendsPage();
}));

// ---------- Contacts rail (right side of Chats) ----------

function renderContacts() {
  if (!state.me) return;
  const others = [...state.people.values()].filter((p) => p.id !== state.me.id);
  const friends = others.filter((p) => state.friends.get(p.id) === 'friends');
  const list = (friends.length ? friends : others.filter((p) => p.online))
    .filter(matchesFilter)
    .sort((a, b) => b.online - a.online || a.displayName.localeCompare(b.displayName));

  $('contacts-title').textContent = friends.length ? 'Contacts' : 'Active now';
  $('contact-list').replaceChildren(
    ...list.map((p) => el('li', {},
      el('button', {
        type: 'button', class: 'contact', title: `Chat with ${p.displayName}`,
        onclick: () => (typeof openPopup === 'function' ? openPopup({ type: 'dm', id: p.id }) : openConv({ type: 'dm', id: p.id })),
      },
        el('span', { class: 'avatar-wrap' }, avatar(p), el('span', { class: `dot ${p.online ? 'on' : ''}` })),
        el('span', { class: 'contact-text' },
          el('span', { class: 'contact-name' }, p.displayName),
          p.online ? null : el('small', { class: 'contact-seen' }, activeLabel(p))
        )
      )
    )),
    list.length ? null : el('li', { class: 'empty' }, friends.length ? 'No one matches.' : 'No one else is online right now.')
  );
}
