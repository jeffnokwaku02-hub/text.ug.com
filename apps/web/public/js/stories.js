/* Stories: photo or text posts that everyone can see for 24 hours.
   Uses helpers and state from chat.js (el, $, avatar, toast, socket, state, uploadFile). */

const STORY_SHOW_MS = 5000;
const SEEN_KEY = 'textug:seen-stories';
const STORY_BGS = ['indigo', 'sunset', 'ocean', 'forest', 'berry', 'charcoal'];

let stories = [];
let seenStories = loadSeen();

function loadSeen() {
  try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY)) || []); } catch { return new Set(); }
}
function markSeen(id) {
  seenStories.add(id);
  try { localStorage.setItem(SEEN_KEY, JSON.stringify([...seenStories].slice(-500))); } catch {}
}

function timeAgo(t) {
  const mins = Math.floor((Date.now() - t) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

// Group active stories by person: you first, then unseen, then most recent.
function storyGroups() {
  const now = Date.now();
  const byUser = new Map();
  for (const st of stories) {
    if (st.expiresAt <= now) continue;
    if (!byUser.has(st.userId)) byUser.set(st.userId, { user: st.user, stories: [] });
    byUser.get(st.userId).stories.push(st);
  }
  const groups = [...byUser.values()];
  const unseen = (g) => g.stories.some((s) => !seenStories.has(s.id));
  const latest = (g) => g.stories[g.stories.length - 1].createdAt;
  const mine = groups.filter((g) => g.user.id === state.me.id);
  const others = groups
    .filter((g) => g.user.id !== state.me.id)
    .sort((a, b) => unseen(b) - unseen(a) || latest(b) - latest(a));
  return [...mine, ...others];
}

// ---------- Stories page: tall cards ----------

// Background of a card: the latest story's photo, or its coloured text.
function storyCardBg(st) {
  if (st.kind === 'image') {
    return el('img', { class: 'scard-bg', src: `/uploads/${encodeURIComponent(st.image)}`, alt: '', loading: 'lazy' });
  }
  return el('div', { class: `scard-bg scard-text bg-${st.bg || 'indigo'}` }, el('span', {}, st.text));
}

function renderStoryCards() {
  if (!state.me) return;
  const groups = storyGroups();
  const mineIndex = groups.findIndex((g) => g.user.id === state.me.id);

  const cards = [
    el('button', { type: 'button', class: 'scard create', onclick: openStoryCreator, title: 'Create story' },
      el('span', { class: 'scard-top', style: `background:${colorFor(state.me.id)}` },
        state.me.avatar ? el('img', { src: picUrl(state.me.avatar), alt: '' }) : initials(state.me.displayName)),
      el('span', { class: 'scard-bottom' },
        el('span', { class: 'scard-plus', 'aria-hidden': 'true' }, '+'),
        el('span', {}, 'Create story')
      )
    ),
  ];

  groups.forEach((g, i) => {
    const latest = g.stories[g.stories.length - 1];
    const unseen = i !== mineIndex && g.stories.some((s) => !seenStories.has(s.id));
    cards.push(
      el('button', { type: 'button', class: 'scard', title: `${g.user.displayName}'s story`, onclick: () => openStoryViewer(groups, i) },
        storyCardBg(latest),
        el('span', { class: `scard-ring ${unseen ? 'unseen' : ''}` }, avatar(g.user)),
        g.stories.length > 1 ? el('span', { class: 'scard-count' }, String(g.stories.length)) : null,
        el('span', { class: 'scard-name' }, i === mineIndex ? 'Your story' : g.user.displayName)
      )
    );
  });

  $('story-cards').replaceChildren(
    ...cards,
    groups.length ? null : el('p', { class: 'stories-empty' }, 'No stories yet.')
  );
}

socket.on('init', (d) => { stories = d.stories || []; renderStoryCards(); });
socket.on('stories', (list) => { stories = list; renderStoryCards(); });
socket.on('me', () => renderStoryCards());
socket.on('userUpdated', (u) => {
  for (const st of stories) if (st.userId === u.id) st.user = { ...st.user, displayName: u.displayName, isAnon: u.isAnon };
  renderStoryCards();
});
setInterval(renderStoryCards, 60 * 1000); // drop expired stories

// ---------- viewer ----------

const viewerEl = $('story-viewer');
const V = { groups: [], gi: 0, si: 0, elapsed: 0, last: 0, raf: 0, paused: false, loading: false, pressAt: 0 };
const currentStory = () => V.groups[V.gi]?.stories[V.si];

function openStoryViewer(groups, gi) {
  V.groups = groups.map((g) => ({ ...g, stories: [...g.stories] }));
  V.gi = gi;
  const first = V.groups[gi].stories.findIndex((s) => !seenStories.has(s.id));
  V.si = first >= 0 ? first : 0;
  viewerEl.showModal();
  showStory();
}

function closeStoryViewer() {
  cancelAnimationFrame(V.raf);
  if (viewerEl.open) viewerEl.close();
}

function showStory() {
  const g = V.groups[V.gi];
  const st = currentStory();
  if (!st) return closeStoryViewer();
  const mine = st.userId === state.me.id;

  V.elapsed = 0;
  V.paused = false;
  V.loading = false;
  $('sv-viewers').hidden = true;

  $('sv-bars').replaceChildren(...g.stories.map((_, i) =>
    el('span', { class: 'sv-bar' }, el('span', { class: 'sv-fill', style: `width:${i < V.si ? 100 : 0}%` }))
  ));
  $('sv-avatar').replaceChildren(avatar(g.user, 'sm'));
  $('sv-name').textContent = mine ? 'You' : g.user.displayName;
  $('sv-time').textContent = timeAgo(st.createdAt);
  $('sv-delete').hidden = !mine;
  $('sv-views').hidden = !mine;

  if (mine) {
    $('sv-views').replaceChildren(icon('eye'), ' …');
    socket.emit('storyViewers', st.id, (res) => {
      if (currentStory() !== st || !res?.viewers) return;
      st.viewers = res.viewers;
      $('sv-views').replaceChildren(icon('eye'), ` ${res.viewers.length}`);
    });
  }

  const content = $('sv-content');
  if (st.kind === 'image') {
    V.loading = true;
    const img = el('img', {
      class: 'sv-image', alt: st.text || `Story from ${g.user.displayName}`,
      src: `/uploads/${encodeURIComponent(st.image)}`,
      onload: () => { V.loading = false; },
      onerror: () => { V.loading = false; },
    });
    content.replaceChildren(img, st.text ? el('div', { class: 'sv-caption' }, st.text) : null);
  } else {
    content.replaceChildren(el('div', { class: `sv-text bg-${st.bg || 'indigo'}` }, el('span', {}, st.text)));
  }

  markSeen(st.id);
  if (!mine) socket.emit('viewStory', st.id);
  renderStoryCards();

  cancelAnimationFrame(V.raf);
  V.last = performance.now();
  V.raf = requestAnimationFrame(tick);
}

function tick(now) {
  const dt = now - V.last;
  V.last = now;
  if (!V.paused && !V.loading) V.elapsed += dt;
  const fill = $('sv-bars').children[V.si]?.firstChild;
  if (fill) fill.style.width = `${Math.min(V.elapsed / STORY_SHOW_MS, 1) * 100}%`;
  if (V.elapsed >= STORY_SHOW_MS) return nextStory();
  V.raf = requestAnimationFrame(tick);
}

function nextStory() {
  const g = V.groups[V.gi];
  if (V.si < g.stories.length - 1) V.si++;
  else if (V.gi < V.groups.length - 1) { V.gi++; V.si = 0; }
  else return closeStoryViewer();
  showStory();
}

function prevStory() {
  if (V.si > 0) V.si--;
  else if (V.gi > 0) { V.gi--; V.si = V.groups[V.gi].stories.length - 1; }
  showStory();
}

// Tap left third = back, elsewhere = next. Press and hold = pause.
const svContent = $('sv-content');
svContent.addEventListener('pointerdown', (e) => {
  V.paused = true;
  V.pressAt = Date.now();
  svContent.setPointerCapture?.(e.pointerId);
});
svContent.addEventListener('pointerup', (e) => {
  V.paused = false;
  if (Date.now() - V.pressAt > 300) return; // that was a hold
  const rect = svContent.getBoundingClientRect();
  if (e.clientX - rect.left < rect.width / 3) prevStory();
  else nextStory();
});
svContent.addEventListener('pointercancel', () => { V.paused = false; });

viewerEl.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowRight') nextStory();
  if (e.key === 'ArrowLeft') prevStory();
});
viewerEl.addEventListener('close', () => cancelAnimationFrame(V.raf));
viewerEl.addEventListener('click', (e) => { if (e.target === viewerEl) closeStoryViewer(); }); // backdrop
$('sv-close').addEventListener('click', closeStoryViewer);

$('sv-views').addEventListener('click', () => {
  const panel = $('sv-viewers');
  if (!panel.hidden) { panel.hidden = true; V.paused = false; return; }
  const list = currentStory()?.viewers || [];
  V.paused = true;
  panel.replaceChildren(
    el('div', { class: 'sv-viewers-head' },
      el('strong', {}, list.length === 1 ? '1 view' : `${list.length} views`),
      el('button', { type: 'button', class: 'sv-btn', 'aria-label': 'Close', onclick: () => { panel.hidden = true; V.paused = false; } }, '×')
    ),
    list.length
      ? el('ul', {}, list.map((v) => el('li', {}, avatar(v, 'sm'), el('span', {}, v.displayName), el('small', {}, timeAgo(v.viewedAt)))))
      : el('p', { class: 'sv-none' }, 'No views yet.')
  );
  panel.hidden = false;
});

$('sv-delete').addEventListener('click', () => {
  const st = currentStory();
  if (!st) return;
  V.paused = true;
  if (!confirm('Delete this story? This cannot be undone.')) { V.paused = false; return; }
  socket.emit('deleteStory', st.id, (res) => {
    if (res?.error) { toast(res.error); V.paused = false; return; }
    const g = V.groups[V.gi];
    g.stories.splice(V.si, 1);
    if (!g.stories.length) {
      V.groups.splice(V.gi, 1);
      if (V.gi >= V.groups.length) return closeStoryViewer();
      V.si = 0;
    } else if (V.si >= g.stories.length) {
      V.si = g.stories.length - 1;
    }
    toast('Story deleted.');
    showStory();
  });
});

// ---------- creator ----------

const creatorEl = $('story-create');
const storyForm = $('story-form');
let storyKind = 'text';
let storyBg = 'indigo';
let storyFile = null;
let storyUrl = null;

function setStoryKind(kind) {
  storyKind = kind;
  storyForm.querySelectorAll('[data-kind]').forEach((t) => {
    t.classList.toggle('active', t.dataset.kind === kind);
    t.setAttribute('aria-selected', String(t.dataset.kind === kind));
  });
  $('story-text-pane').hidden = kind !== 'text';
  $('story-image-pane').hidden = kind !== 'image';
}

function setStoryBg(bg) {
  storyBg = bg;
  $('story-text-preview').className = `story-text-preview bg-${bg}`;
  $('story-swatches').querySelectorAll('.swatch').forEach((s) => s.setAttribute('aria-checked', String(s.dataset.bg === bg)));
}

$('story-swatches').replaceChildren(...STORY_BGS.map((bg) =>
  el('button', { type: 'button', role: 'radio', class: `swatch bg-${bg}`, 'data-bg': bg, 'aria-label': bg, onclick: () => setStoryBg(bg) })
));

function clearStoryFile() {
  if (storyUrl) URL.revokeObjectURL(storyUrl);
  storyFile = storyUrl = null;
  $('story-image-preview').hidden = true;
  $('story-image-preview').removeAttribute('src');
  $('story-pick-label').hidden = false;
  $('story-file').value = '';
}

function openStoryCreator() {
  storyForm.reset();
  storyForm.querySelector('.error').textContent = '';
  clearStoryFile();
  setStoryKind('text');
  setStoryBg('indigo');
  closeSidebar();
  creatorEl.showModal();
  $('story-text').focus();
}

storyForm.querySelectorAll('[data-kind]').forEach((t) => t.addEventListener('click', () => setStoryKind(t.dataset.kind)));
$('story-cancel').addEventListener('click', () => creatorEl.close());
$('story-pick').addEventListener('click', () => $('story-file').click());
$('story-file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const errorEl = storyForm.querySelector('.error');
  if (!IMAGE_TYPES.includes(file.type)) return (errorEl.textContent = 'Only PNG, JPEG, GIF or WebP images can be shared.');
  if (file.size > MAX_IMAGE_BYTES) return (errorEl.textContent = 'That image is too big. The limit is 5 MB.');
  errorEl.textContent = '';
  clearStoryFile();
  storyFile = file;
  storyUrl = URL.createObjectURL(file);
  $('story-image-preview').src = storyUrl;
  $('story-image-preview').hidden = false;
  $('story-pick-label').hidden = true;
});

storyForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = storyForm.querySelector('.error');
  const button = $('story-submit');
  errorEl.textContent = '';

  let payload;
  if (storyKind === 'text') {
    const text = $('story-text').value.trim();
    if (!text) return (errorEl.textContent = 'Write something for your story.');
    payload = { kind: 'text', text, bg: storyBg };
  } else {
    if (!storyFile) return (errorEl.textContent = 'Choose a photo first.');
    payload = { kind: 'image', text: $('story-caption').value.trim() };
  }

  button.disabled = true;
  try {
    if (payload.kind === 'image') payload.image = await uploadFile(storyFile);
    const res = await new Promise((resolve) => socket.emit('postStory', payload, resolve));
    if (res?.error) throw new Error(res.error);
    creatorEl.close();
    clearStoryFile();
    toast('Your story is live for 24 hours.');
  } catch (err) {
    errorEl.textContent = err.message;
  } finally {
    button.disabled = false;
  }
});
