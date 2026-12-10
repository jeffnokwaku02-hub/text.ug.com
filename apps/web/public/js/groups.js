/* Group chats: create, add people, members, rename, leave.
   Uses helpers and state from chat.js (el, $, avatar, groupAvatar, toast, socket, state,
   renderLists, renderHeader, openConv). */

const GROUP_ICONS = {
  addPerson: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-3.3 0-7 1.6-7 4.5V21h14v-2.5c0-2.9-3.7-4.5-7-4.5zm10-6V5h-2v3h-3v2h3v3h2v-3h3V8h-3z"/></svg>',
  info: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zm-1 8v7h2v-7h-2zm1-4a1.25 1.25 0 1 0 0 2.5A1.25 1.25 0 0 0 12 6z"/></svg>',
};
const svgButton = (icon, label, onclick) => {
  const b = el('button', { type: 'button', class: 'round-btn accent', title: label, 'aria-label': label, onclick });
  b.innerHTML = GROUP_ICONS[icon];
  return b;
};

let leavingGroupId = null;

socket.on('groups', (list) => {
  state.groups = new Map(list.map((g) => [g.id, g]));
  if (state.active?.type === 'group' && !state.groups.has(state.active.id)) {
    if (leavingGroupId !== state.active.id) toast('You were removed from that group.');
    openConv({ type: 'room', id: state.rooms[0].id });
  }
  leavingGroupId = null;
  renderLists();
  renderHeader();
  if (groupInfoEl.open) renderGroupInfo();
});

// Buttons in the chat header when a group is open.
function renderGroupActions() {
  const g = state.groups.get(state.active?.id);
  if (!g) return;
  $('chat-actions').replaceChildren(
    svgButton('addPerson', 'Add people', () => openGroupDialog(g.id)),
    svgButton('info', 'Group info', () => openGroupInfo(g.id))
  );
}

// ---------- create group / add people ----------

const groupDialog = $('group-dialog');
const groupForm = $('group-form');
const groupPicked = new Set();
let groupDialogFor = null; // null = creating a new group, otherwise the group id we're adding to

function openGroupDialog(groupId = null) {
  groupDialogFor = groupId;
  groupPicked.clear();
  groupForm.reset();
  groupForm.querySelector('.error').textContent = '';
  const g = groupId ? state.groups.get(groupId) : null;
  $('group-dialog-title').textContent = g ? `Add people to ${g.name}` : 'New group chat';
  $('group-name-field').hidden = !!g;
  $('group-submit').textContent = g ? 'Add' : 'Create group';
  renderGroupPicker();
  closeSidebar();
  groupDialog.showModal();
  (g ? $('group-search') : $('group-name')).focus();
}

function renderGroupPicker() {
  const g = groupDialogFor ? state.groups.get(groupDialogFor) : null;
  const inGroup = new Set(g ? g.members.map((m) => m.id) : []);
  const f = $('group-search').value.trim().toLowerCase();
  const isFriend = (p) => state.friends.get(p.id) === 'friends';
  const candidates = [...state.people.values()]
    .filter((p) => p.id !== state.me.id && !inGroup.has(p.id))
    .filter((p) => !f || p.displayName.toLowerCase().includes(f) || (p.username || '').toLowerCase().includes(f))
    .sort((a, b) => isFriend(b) - isFriend(a) || b.online - a.online || a.displayName.localeCompare(b.displayName));

  $('group-people').replaceChildren(
    ...candidates.map((p) => {
      const checkbox = el('input', { type: 'checkbox', checked: groupPicked.has(p.id) });
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) groupPicked.add(p.id); else groupPicked.delete(p.id);
        updatePickedCount();
      });
      return el('li', {},
        el('label', { class: 'pick' },
          el('span', { class: 'avatar-wrap' }, avatar(p), el('span', { class: `dot ${p.online ? 'on' : ''}` })),
          el('span', { class: 'pick-text' },
            el('strong', {}, p.displayName),
            el('small', {}, [isFriend(p) ? 'Friend' : null, p.isAnon ? 'Anonymous' : p.username ? `@${p.username}` : null, p.online ? 'Active now' : null].filter(Boolean).join(' · '))
          ),
          checkbox
        )
      );
    }),
    candidates.length ? null : el('li', { class: 'empty' }, f ? 'No one matches.' : 'No one else to add yet.')
  );
  updatePickedCount();
}

function updatePickedCount() {
  $('group-picked-count').textContent = groupPicked.size ? `${groupPicked.size} selected` : '';
}

$('group-search').addEventListener('input', renderGroupPicker);
$('group-cancel').addEventListener('click', () => groupDialog.close());
$('new-group').addEventListener('click', () => openGroupDialog());
$('new-group-2').addEventListener('click', () => openGroupDialog());

groupForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const errorEl = groupForm.querySelector('.error');
  const members = [...groupPicked];
  errorEl.textContent = '';
  if (!members.length) return (errorEl.textContent = 'Pick at least one person.');

  const button = $('group-submit');
  button.disabled = true;
  const done = (res) => {
    button.disabled = false;
    if (res?.error) return (errorEl.textContent = res.error);
    groupDialog.close();
    if (res.group) {
      state.groups.set(res.group.id, res.group);
      openConv({ type: 'group', id: res.group.id });
    } else {
      toast(members.length === 1 ? 'Added 1 person.' : `Added ${members.length} people.`);
    }
  };

  if (groupDialogFor) {
    socket.emit('groupAdd', { groupId: groupDialogFor, userIds: members }, done);
  } else {
    const name = $('group-name').value.trim();
    if (!name) { button.disabled = false; return (errorEl.textContent = 'Give your group a name.'); }
    socket.emit('createGroup', { name, members }, done);
  }
});

// ---------- group info: members, rename, leave ----------

const groupInfoEl = $('group-info');
let groupInfoId = null;

function openGroupInfo(id) {
  groupInfoId = id;
  renderGroupInfo();
  groupInfoEl.showModal();
}

function renderGroupInfo() {
  const g = state.groups.get(groupInfoId);
  if (!g) return groupInfoEl.close();
  const iAmAdmin = g.ownerId === state.me.id;

  $('gi-avatar').replaceChildren(groupAvatar(g, 'lg'));
  $('gi-name').textContent = g.name;
  $('gi-count').textContent = `${g.members.length} members`;
  if (document.activeElement !== $('gi-rename-input')) $('gi-rename-input').value = g.name;

  $('gi-members').replaceChildren(...g.members.map((m) => {
    const me = m.id === state.me.id;
    const online = me || state.people.get(m.id)?.online;
    return el('li', {},
      el('div', { class: 'pick' },
        el('span', { class: 'avatar-wrap' }, avatar(m), el('span', { class: `dot ${online ? 'on' : ''}` })),
        el('button', {
          type: 'button', class: 'pick-text link-like', disabled: me,
          title: me ? null : `Message ${m.displayName}`,
          onclick: () => { groupInfoEl.close(); openConv({ type: 'dm', id: m.id }); },
        },
          el('strong', {}, me ? `${m.displayName} (you)` : m.displayName),
          el('small', {}, [m.id === g.ownerId ? 'Admin' : 'Member', m.isAnon ? 'Anonymous' : null].filter(Boolean).join(' · '))
        ),
        iAmAdmin && !me
          ? el('button', {
            type: 'button', class: 'btn secondary small', onclick: () => {
              if (!confirm(`Remove ${m.displayName} from ${g.name}?`)) return;
              socket.emit('groupRemove', { groupId: g.id, userId: m.id }, (res) => res?.error && toast(res.error));
            },
          }, 'Remove')
          : null
      )
    );
  }));
}

$('gi-close').addEventListener('click', () => groupInfoEl.close());
$('gi-add').addEventListener('click', () => { groupInfoEl.close(); openGroupDialog(groupInfoId); });

$('gi-rename').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('gi-rename-input').value.trim();
  const g = state.groups.get(groupInfoId);
  if (!g || !name || name === g.name) return;
  socket.emit('groupRename', { groupId: g.id, name }, (res) => {
    if (res?.error) return toast(res.error);
    $('gi-rename-input').blur();
    toast('Group renamed.');
  });
});

$('gi-leave').addEventListener('click', () => {
  const g = state.groups.get(groupInfoId);
  if (!g || !confirm(`Leave ${g.name}? You won’t get its messages anymore.`)) return;
  leavingGroupId = g.id;
  socket.emit('groupLeave', g.id, (res) => {
    if (res?.error) { leavingGroupId = null; return toast(res.error); }
    groupInfoEl.close();
    toast(`You left ${g.name}.`);
  });
});
