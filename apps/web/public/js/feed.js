/* Home: the news feed (posts with photos, likes, comments and shares), the left shortcut menu,
   a simple profile view (someone's posts) and the Contacts column.
   Uses helpers and state from chat.js (el, $, avatar, toast, socket, state, setView, openConv,
   uploadFile, openLightbox, openPublicDialog, isBlocked) and openReport from safety.js. */

// ---------- small helpers shared with market.js, pages.js and events.js ----------

function timeAgo(t) {
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return 'Just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d`;
  return new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric', year: d > 300 ? 'numeric' : undefined });
}

// Plain text with clickable links (never inserted as HTML).
function richText(text, cls = '') {
  const node = el('div', { class: cls });
  const parts = String(text || '').split(/(https?:\/\/[^\s<]+)/g);
  parts.forEach((part, i) => {
    if (i % 2) node.append(el('a', { href: part, target: '_blank', rel: 'noopener noreferrer nofollow' }, part));
    else if (part) node.append(part);
  });
  return node;
}

// Posting, Pages, Events and Marketplace use your real account (not an anonymous identity).
function needsRealAccount(what) {
  toast(state.me?.isPersona ? `Switch off anonymous mode to ${what}.` : `Create an account to ${what}.`);
  openPublicDialog(); // in anonymous mode this opens the Anonymous mode dialog instead
}

const emitAsync = (event, payload) => new Promise((resolve) => socket.emit(event, payload, resolve));

// Handle an error reply; offers account creation when the action needs one. Returns true if it failed.
function failed(res, errorEl) {
  if (!res?.error) return false;
  if (res.needsAccount) {
    toast(res.error);
    openPublicDialog();
  } else if (errorEl) {
    errorEl.textContent = res.error;
  } else {
    toast(res.error);
  }
  return true;
}

// A photo picker: previews with remove buttons, used by the post, listing and event dialogs.
function photoPicker(container, max) {
  let files = [];
  const render = () => {
    container.replaceChildren(...files.map((f, i) => el('div', { class: 'photo-pick' },
      el('img', { src: f.url, alt: '' }),
      el('button', { type: 'button', class: 'photo-pick-x', 'aria-label': 'Remove photo', onclick: () => {
        URL.revokeObjectURL(f.url);
        files.splice(i, 1);
        render();
      } }, '×'))));
    container.hidden = !files.length;
  };
  return {
    add(list) {
      for (const file of list) {
        if (files.length >= max) { toast(`You can add up to ${max} photo${max > 1 ? 's' : ''}.`); break; }
        if (!IMAGE_TYPES.includes(file.type)) { toast('Only PNG, JPEG, GIF or WebP images can be added.'); continue; }
        if (file.size > MAX_IMAGE_BYTES) { toast(`${file.name || 'That image'} is over 5 MB.`); continue; }
        files.push({ file, url: URL.createObjectURL(file) });
      }
      render();
    },
    clear() { files.forEach((f) => URL.revokeObjectURL(f.url)); files = []; render(); },
    count: () => files.length,
    async upload() { return Promise.all(files.map((f) => uploadFile(f.file))); },
  };
}

// 1–4 photos laid out like a social feed: 1 big; 2 side by side; 3–4 one big plus a row.
function photoGrid(images, { onOpen } = {}) {
  if (!images?.length) return null;
  const n = images.length;
  return el('div', { class: `photo-grid n${Math.min(n, 4)}` },
    ...images.map((name, i) => el('button', { type: 'button', class: 'photo-cell', 'aria-label': `Open photo ${i + 1} of ${n}`,
      onclick: () => (onOpen ? onOpen(i) : openLightbox(picUrl(name))) },
    el('img', { src: picUrl(name), alt: '', loading: 'lazy' }))));
}

// ---------- feed instances (Home, a profile, a Page) ----------

const postCache = new Map(); // id -> post (shared by every feed on screen)
const feeds = new Set();

class Feed {
  // query: {} for everything, { userId } for one person's posts, { pageId } for a Page
  constructor(listEl, moreEl, query = {}) {
    this.listEl = listEl;
    this.moreEl = moreEl;
    this.query = query;
    this.ids = [];
    this.hasMore = true;
    this.loading = false;
    feeds.add(this);
    this.observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) this.loadMore();
    }, { rootMargin: '600px' });
    this.observer.observe(moreEl);
  }
  matches(post) {
    if (this.query.pageId) return post.page?.id === this.query.pageId;
    if (this.query.userId) return !post.page && post.author.id === this.query.userId;
    return true;
  }
  reset(query = this.query) {
    this.query = { ...query }; // a new object, so replies for the old query are ignored
    this.loadedOnce = true;
    this.loading = false;
    this.ids = [];
    this.hasMore = true;
    this.listEl.replaceChildren();
    this.renderMore();
    this.loadMore();
  }
  async loadMore() {
    if (this.loading || !this.hasMore || !state.me) return;
    this.loading = true;
    this.renderMore();
    const before = this.ids.length ? this.ids[this.ids.length - 1] : undefined;
    const query = this.query;
    const res = await emitAsync('feed', { ...query, before });
    if (query !== this.query) return; // reset or switched to another feed meanwhile
    this.loading = false;
    if (failed(res)) { this.renderMore(); return; }
    for (const p of res.posts) {
      postCache.set(p.id, p);
      if (this.ids.includes(p.id)) continue;
      this.ids.push(p.id);
      const card = postCard(p);
      if (card) this.listEl.append(card);
    }
    this.hasMore = res.hasMore;
    this.renderMore();
    // keep filling if the screen isn't full yet
    if (this.hasMore && this.moreEl.getBoundingClientRect().top < window.innerHeight + 600) this.loadMore();
  }
  renderMore() {
    this.moreEl.replaceChildren(
      this.loading ? el('div', { class: 'feed-loading' }, el('span', { class: 'spinner' }), 'Loading posts…')
        : !this.hasMore ? el('div', { class: 'feed-end' }, this.ids.length ? 'You’re all caught up'
          : this.query.userId || this.query.pageId ? 'No posts yet.' : 'No posts yet.')
          : null
    );
  }
  prepend(post) {
    if (!this.matches(post) || this.ids.includes(post.id)) return;
    this.ids.unshift(post.id);
    const card = postCard(post);
    if (card) this.listEl.prepend(card);
    this.renderMore();
  }
  remove(id) {
    this.ids = this.ids.filter((x) => x !== id);
    this.renderMore();
  }
  rerender() {
    this.listEl.replaceChildren(...this.ids.map((id) => postCache.get(id)).filter(Boolean).map(postCard).filter(Boolean));
  }
}

// ---------- a post card ----------

const LIKE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 21h4V9H2v12zm20-11a2 2 0 0 0-2-2h-6.3l1-4.6v-.3c0-.4-.2-.8-.4-1.1L13.2 1 6.6 7.6C6.2 8 6 8.5 6 9v10a2 2 0 0 0 2 2h9c.8 0 1.5-.5 1.8-1.2l3-7.1c.1-.2.2-.5.2-.7v-2z"/></svg>';
const COMMENT_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3C6.5 3 2 6.9 2 11.6c0 2.4 1.2 4.6 3.1 6.1L4.4 21l3.8-1.9c1.2.4 2.5.6 3.8.6 5.5 0 10-3.9 10-8.6S17.5 3 12 3zm0 15.2c-1.2 0-2.3-.2-3.4-.6l-.4-.1-1.6.8.3-1.5-.4-.3C4.9 15.3 4 13.5 4 11.6 4 8 7.6 5 12 5s8 3 8 6.6-3.6 6.6-8 6.6z"/></svg>';
const SHARE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4v4C7 9 4 14 3 19c2.5-3.5 6-5.1 11-5.1V18l7-7-7-7z"/></svg>';
const iconHtml = (html) => { const s = el('span', { class: 'pa-icon' }); s.innerHTML = html; return s; };

function postAuthorLine(post) {
  if (post.page) {
    return el('div', { class: 'post-who' },
      el('button', { type: 'button', class: 'post-name', onclick: () => call('openPage', post.page.id) }, post.page.name),
      el('small', {}, timeAgo(post.createdAt), ' · Page'));
  }
  return el('div', { class: 'post-who' },
    el('span', {},
      el('button', { type: 'button', class: 'post-name', onclick: () => openProfile(post.author.id) }, post.author.displayName),
      post.isShare ? el('span', { class: 'post-did' }, ' shared a post') : null),
    el('small', { title: new Date(post.createdAt).toLocaleString() }, timeAgo(post.createdAt), ' · ', icon('globe', 'post-vis')));
}

function postAvatar(post) {
  if (post.page) {
    return el('button', { type: 'button', class: 'post-av', onclick: () => call('openPage', post.page.id), 'aria-label': post.page.name },
      pageAvatar(post.page));
  }
  return el('button', { type: 'button', class: 'post-av', onclick: () => openProfile(post.author.id), 'aria-label': post.author.displayName },
    avatar(post.author));
}

function pageAvatar(page, size = '') {
  return el('span', { class: `avatar page-avatar ${size}`, style: `background:${colorFor(page.id + 5)}`, 'aria-hidden': 'true' }, initials(page.name));
}

function postCard(post) {
  if (isBlocked(post.author.id)) return null;
  const more = el('button', { type: 'button', class: 'round-btn ghost-round', title: 'More', 'aria-label': 'Post options',
    onclick: (e) => { e.stopPropagation(); openPostMenu(post, e.currentTarget); } });
  more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4z"/></svg>';

  // el() skips null children (Element.append would print "null")
  const card = el('article', { class: 'post', 'data-pid': post.id },
    el('header', { class: 'post-head' }, postAvatar(post), postAuthorLine(post), more),
    post.body ? richText(post.body, `post-body ${!post.images?.length && !post.isShare && post.body.length < 90 ? 'big' : ''}`) : null,
    post.isShare ? sharedBlock(post.shared) : photoGrid(post.images),
    el('div', { class: 'post-stats' }),
    el('div', { class: 'post-actions' },
      el('button', { type: 'button', class: 'pa like', onclick: () => toggleLike(post.id) }, iconHtml(LIKE_ICON), el('span', { class: 'pa-label' }, 'Like')),
      el('button', { type: 'button', class: 'pa', onclick: () => focusComment(card) }, iconHtml(COMMENT_ICON), el('span', {}, 'Comment')),
      el('button', { type: 'button', class: 'pa', onclick: () => openShare(post) }, iconHtml(SHARE_ICON), el('span', {}, 'Share'))),
    el('div', { class: 'post-comments' })
  );
  renderStats(card, post);
  renderComments(card, post);
  return card;
}

function sharedBlock(shared) {
  if (!shared || shared.missing) {
    return el('div', { class: 'shared missing' }, el('strong', {}, 'This content isn’t available right now'),
      el('small', {}, 'The original post was deleted.'));
  }
  return el('div', { class: 'shared' },
    photoGrid(shared.images),
    el('div', { class: 'shared-inner' },
      el('header', { class: 'post-head' }, postAvatar(shared), postAuthorLine(shared)),
      shared.body ? richText(shared.body, 'post-body') : null));
}

function renderStats(card, post) {
  const stats = card.querySelector('.post-stats');
  const likeText = post.likes
    ? post.liked
      ? post.likes === 1 ? 'You' : `You and ${post.likes - 1} other${post.likes > 2 ? 's' : ''}`
      : String(post.likes)
    : '';
  stats.hidden = !post.likes && !post.comments && !post.shares;
  stats.replaceChildren(
    post.likes ? el('span', { class: 'ps-likes', title: (post.likers || []).join('\n') }, el('span', { class: 'ps-like-badge' }, icon('like')), likeText) : el('span'),
    el('span', { class: 'ps-right' },
      post.comments ? el('button', { type: 'button', class: 'ps-link', onclick: () => loadAllComments(post.id) }, `${post.comments} comment${post.comments > 1 ? 's' : ''}`) : null,
      post.shares ? el('span', {}, `${post.shares} share${post.shares > 1 ? 's' : ''}`) : null)
  );
  const like = card.querySelector('.pa.like');
  like.classList.toggle('on', !!post.liked);
  like.setAttribute('aria-pressed', String(!!post.liked));
}

function commentNode(c, post) {
  const canDelete = c.author.id === state.me.id || post.author.id === state.me.id;
  return el('div', { class: 'cmt', 'data-cid': c.id },
    el('button', { type: 'button', class: 'post-av small', onclick: () => openProfile(c.author.id), 'aria-label': c.author.displayName }, avatar(c.author, 'sm')),
    el('div', { class: 'cmt-main' },
      el('div', { class: 'cmt-bubble' },
        el('button', { type: 'button', class: 'cmt-name', onclick: () => openProfile(c.author.id) }, c.author.displayName),
        richText(c.body, 'cmt-text')),
      el('div', { class: 'cmt-meta' },
        el('span', { title: new Date(c.createdAt).toLocaleString() }, timeAgo(c.createdAt)),
        canDelete ? el('button', { type: 'button', class: 'cmt-act', onclick: async () => {
          if (!confirm('Delete this comment?')) return;
          failed(await emitAsync('comment:delete', c.id));
        } }, 'Delete') : null)));
}

function renderComments(card, post) {
  const box = card.querySelector('.post-comments');
  const list = (post.allComments || post.recentComments || []).filter((c) => !isBlocked(c.author.id));
  const hidden = post.comments - (post.allComments ? post.allComments.length : (post.recentComments || []).length);
  const input = box.querySelector('textarea');
  const draft = input?.value || '';
  const focused = document.activeElement === input;

  const field = el('textarea', { rows: '1', maxlength: '1000', placeholder: 'Write a comment…', 'aria-label': 'Write a comment' });
  field.value = draft;
  const send = async () => {
    const body = field.value.trim();
    if (!body) return;
    field.disabled = true;
    const res = await emitAsync('comment:add', { postId: post.id, body });
    field.disabled = false;
    if (failed(res)) return;
    field.value = '';
    field.style.height = 'auto';
    field.focus();
  };
  field.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  field.addEventListener('input', () => { field.style.height = 'auto'; field.style.height = `${Math.min(field.scrollHeight, 120)}px`; });

  box.replaceChildren(
    hidden > 0 && !post.allComments
      ? el('button', { type: 'button', class: 'ps-link more-cmts', onclick: () => loadAllComments(post.id) }, `View ${hidden > 1 ? `all ${post.comments}` : 'more'} comments`)
      : null,
    ...list.map((c) => commentNode(c, post)),
    el('div', { class: 'cmt-new' }, avatar(state.me, 'sm'), el('div', { class: 'cmt-input' }, field,
      el('button', { type: 'button', class: 'cmt-send', 'aria-label': 'Post comment', onclick: send }, icon('send'))))
  );
  if (focused) field.focus();
}

function focusComment(card) {
  card.querySelector('.post-comments textarea')?.focus();
}

// Redraw the stats/comments of every copy of a post on screen.
function refreshPost(id) {
  const post = postCache.get(id);
  if (!post) return;
  document.querySelectorAll(`.post[data-pid="${id}"]`).forEach((card) => {
    renderStats(card, post);
    renderComments(card, post);
  });
}

async function toggleLike(id) {
  const post = postCache.get(id);
  if (!post) return;
  const liked = !post.liked;
  // update right away; the server's count follows
  post.liked = liked;
  post.likes = Math.max(0, post.likes + (liked ? 1 : -1));
  refreshPost(id);
  const res = await emitAsync('post:like', { postId: id, liked });
  if (failed(res)) { post.liked = !liked; post.likes = Math.max(0, post.likes + (liked ? -1 : 1)); refreshPost(id); }
}

async function loadAllComments(id) {
  const res = await emitAsync('post:comments', id);
  if (failed(res)) return;
  const post = postCache.get(id);
  if (!post) return;
  post.allComments = res.comments;
  refreshPost(id);
}

// ---------- post menu ----------

const postMenu = el('div', { class: 'msg-menu', role: 'menu', hidden: true });
document.body.append(postMenu);
function openPostMenu(post, anchor) {
  if (!postMenu.hidden) return (postMenu.hidden = true);
  const mine = post.author.id === state.me.id;
  const item = (label, fn, cls = '') => el('button', { type: 'button', role: 'menuitem', class: `msg-menu-item ${cls}`,
    onclick: () => { postMenu.hidden = true; fn(); } }, label);
  postMenu.replaceChildren(
    mine ? item([icon('trash'), 'Delete post'], async () => {
      if (!confirm('Delete this post? This can’t be undone.')) return;
      failed(await emitAsync('post:delete', post.id));
    }, 'danger') : null,
    !mine ? item([icon('flag'), `Report ${post.author.displayName}`], () => openReport(post.author.id)) : null,
    !mine && !post.page ? item([icon('message'), `Message ${post.author.displayName}`], () => openConv({ type: 'dm', id: post.author.id })) : null,
    item([icon('copy'), 'Copy text'], () => navigator.clipboard?.writeText(post.body || '').then(() => toast('Copied.'), () => toast('Couldn’t copy.')))
  );
  postMenu.hidden = false;
  const r = anchor.getBoundingClientRect();
  postMenu.style.left = `${Math.min(Math.max(8, r.right - postMenu.offsetWidth), window.innerWidth - postMenu.offsetWidth - 8)}px`;
  postMenu.style.top = `${r.bottom + 6 + postMenu.offsetHeight > window.innerHeight ? r.top - postMenu.offsetHeight - 6 : r.bottom + 6}px`;
}
document.addEventListener('click', (e) => { if (!postMenu.hidden && !e.composedPath().includes(postMenu)) postMenu.hidden = true; });
document.addEventListener('scroll', () => { postMenu.hidden = true; }, true);

// ---------- share ----------

const shareDialog = $('share-dialog');
let shareTarget = null;
function openShare(post) {
  if (state.me.isAnon) return needsRealAccount('share posts');
  shareTarget = post.isShare && post.shared && !post.shared.missing ? post.shared : post;
  $('share-form').reset();
  $('share-form').querySelector('.error').textContent = '';
  $('share-preview').replaceChildren(sharedBlock(shareTarget));
  shareDialog.showModal();
  $('share-body').focus();
}
$('share-cancel').addEventListener('click', () => shareDialog.close());
$('share-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const res = await emitAsync('post:share', { postId: shareTarget.id, body: $('share-body').value });
  if (failed(res, $('share-form').querySelector('.error'))) return;
  shareDialog.close();
  toast('Shared to your feed.');
});

// ---------- create post ----------

const postDialog = $('post-dialog');
const postPhotos = photoPicker($('post-photos'), 4);
const FEELINGS = [['😊', 'happy'], ['😍', 'loved'], ['🥳', 'excited'], ['🙏', 'thankful'], ['😎', 'cool'], ['😴', 'tired'], ['😢', 'sad'], ['🤔', 'curious']];

function openComposer({ photo = false, feeling = false, pageId = null } = {}) {
  if (state.me.isAnon) return needsRealAccount('post');
  $('post-form').querySelector('.error').textContent = '';
  postPhotos.clear();
  $('post-body').value = '';
  const myPages = (state.pages || []).filter((p) => p.ownerId === state.me.id);
  $('post-as').replaceChildren(
    el('option', { value: '' }, `${state.me.displayName} (you)`),
    ...myPages.map((p) => el('option', { value: String(p.id) }, p.name)));
  $('post-as').value = pageId ? String(pageId) : '';
  $('post-as').hidden = !myPages.length;
  updatePostAs();
  postDialog.showModal();
  $('post-body').focus();
  if (photo) $('post-file').click();
  if (feeling) showFeelings();
}
function updatePostAs() {
  const pageId = Number($('post-as').value) || null;
  const page = pageId && (state.pages || []).find((p) => p.id === pageId);
  $('post-as-avatar').replaceChildren(page ? pageAvatar(page) : avatar(state.me));
  $('post-as-name').textContent = page ? page.name : state.me.displayName;
  $('post-body').placeholder = page ? `Write something as ${page.name}…` : `Share an update with campus, ${state.me.displayName.split(' ')[0]}…`;
}
$('post-as').addEventListener('change', updatePostAs);

function showFeelings() {
  const box = $('post-photos').parentElement.querySelector('.feelings') || el('div', { class: 'feelings' });
  box.replaceChildren(...FEELINGS.map(([emoji, word]) => el('button', { type: 'button', class: 'feeling', onclick: () => {
    const body = $('post-body');
    body.value = `${body.value.replace(/\s*— feeling .*$/, '')}${body.value.trim() ? ' ' : ''}— feeling ${word} ${emoji}`;
    box.remove();
    body.focus();
  } }, `${emoji} ${word}`)));
  $('post-photos').before(box);
}

$('post-add-photo').addEventListener('click', () => $('post-file').click());
$('post-add-feeling').addEventListener('click', showFeelings);
$('post-file').addEventListener('change', (e) => { postPhotos.add([...e.target.files]); e.target.value = ''; });
$('post-cancel').addEventListener('click', () => postDialog.close());
postDialog.addEventListener('close', () => postDialog.querySelector('.feelings')?.remove());
$('post-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('post-form').querySelector('.error');
  errorEl.textContent = '';
  const body = $('post-body').value.trim();
  if (!body && !postPhotos.count()) return (errorEl.textContent = 'Write something or add a photo.');
  const button = $('post-submit');
  button.disabled = true;
  button.textContent = 'Posting…';
  try {
    const images = await postPhotos.upload();
    const res = await emitAsync('post:create', { body, images, pageId: Number($('post-as').value) || null });
    if (failed(res, errorEl)) return;
    postDialog.close();
    postPhotos.clear();
  } catch (err) {
    errorEl.textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = 'Post';
  }
});

document.querySelectorAll('[data-composer]').forEach((b) => b.addEventListener('click', () => {
  const kind = b.dataset.composer;
  if (kind === 'event') { setView('events'); return call('openEventDialog'); }
  openComposer({ photo: kind === 'photo', feeling: kind === 'feeling', pageId: homeFeed.query.pageId ?? null });
}));
$('composer-open').addEventListener('click', () => openComposer());

// ---------- live updates ----------

socket.on('post:new', (post) => {
  post.liked = false;
  const existing = postCache.get(post.id);
  postCache.set(post.id, existing ? { ...post, liked: existing.liked } : post);
  for (const f of feeds) f.prepend(postCache.get(post.id));
});
socket.on('post:stats', ({ id, likes, comments, shares, likers }) => {
  const post = postCache.get(id);
  if (!post) return;
  Object.assign(post, { likes, comments, shares, likers });
  // our own like might be counted before the reply arrives: keep "liked" consistent with the count
  if (!likes) post.liked = false;
  refreshPost(id);
});
socket.on('post:deleted', ({ id }) => {
  postCache.delete(id);
  for (const f of feeds) f.remove(id);
  document.querySelectorAll(`.post[data-pid="${id}"]`).forEach((n) => n.remove());
  // shares of it now show "unavailable"
  for (const p of postCache.values()) {
    if (p.shared?.id === id) { p.shared = { missing: true }; for (const f of feeds) if (f.ids.includes(p.id)) f.rerender(); }
  }
});
socket.on('comment:new', (c) => {
  const post = postCache.get(c.postId);
  if (!post) return;
  if (post.allComments) post.allComments.push(c);
  else post.recentComments = [...(post.recentComments || []), c].slice(-2);
  refreshPost(c.postId);
});
socket.on('comment:deleted', ({ id, postId }) => {
  const post = postCache.get(postId);
  if (!post) return;
  if (post.allComments) post.allComments = post.allComments.filter((c) => c.id !== id);
  post.recentComments = (post.recentComments || []).filter((c) => c.id !== id);
  refreshPost(postId);
});
socket.on('blocks', () => { for (const f of feeds) f.rerender(); });

// ---------- Home view: shortcuts, composer, feed, profile ----------

const homeFeed = new Feed($('feed'), $('feed-more'));

function renderShortcuts() {
  if (!state.me) return;
  const row = (icon, label, onclick, extra = null) => el('li', {},
    el('button', { type: 'button', class: 'shortcut', onclick }, icon, el('span', { class: 'shortcut-label' }, label), extra));
  const sc = (name) => el('span', { class: 'sc-icon' }, ICON_PATHS[name] ? icon(name) : name);
  const incoming = [...state.friends.values()].filter((s) => s === 'incoming').length;
  const unread = [...state.unread.values()].reduce((a, b) => a + b, 0);
  const groupChats = () => { setView('chats'); document.querySelector('#group-list')?.scrollIntoView({ block: 'start' }); };
  $('home-shortcuts').replaceChildren(
    row(avatar(state.me), state.me.displayName, () => openProfile(state.me.id)),
    row(sc('friends'), 'Friends', () => setView('friends'), incoming ? el('span', { class: 'badge' }, String(incoming)) : null),
    row(sc('chats'), 'Chats', () => setView('chats'), unread ? el('span', { class: 'badge' }, unread > 99 ? '99+' : String(unread)) : null),
    row(sc('groups'), 'Groups', groupChats),
    row(sc('#'), 'Rooms', () => { setView('chats'); document.querySelector('#room-list')?.scrollIntoView({ block: 'start' }); }),
    row(sc('stories'), 'Stories', () => setView('stories')),
    row(sc('store'), 'Marketplace', () => setView('market')),
    row(sc('flag'), 'Pages', () => setView('pages')),
    row(sc('event'), 'Events', () => setView('events'))
  );
  // phones: the same shortcuts as a scrollable row of chips above the feed
  const chip = (label, fn) => el('button', { type: 'button', class: 'home-chip', onclick: fn }, label);
  $('home-chips').replaceChildren(
    chip([icon('person'), 'Your posts'], () => openProfile(state.me.id)),
    chip([icon('flag'), 'Pages'], () => setView('pages')),
    chip([icon('event'), 'Events'], () => setView('events')),
    chip([icon('groups'), 'Groups'], groupChats),
    chip([icon('stories'), 'Stories'], () => setView('stories')));
}

function renderComposerCard() {
  if (!state.me) return;
  $('composer-avatar').replaceChildren(avatar(state.me));
  $('composer-open').textContent = state.me.isPersona
    ? 'You’re anonymous. Switch back to your account to post.'
    : state.me.isAnon
      ? 'Create an account to post on TextUG'
    : `Share an update with campus, ${state.me.displayName.split(' ')[0]}…`;
}

// A person's posts, with a small profile header. openProfile(null) goes back to the full feed.
function openProfile(userId) {
  setView('home');
  if (!userId) {
    $('feed-head').replaceChildren();
    $('composer-card').hidden = false;
    homeFeed.reset({});
  } else {
    renderProfileHead(userId);
    $('composer-card').hidden = userId !== state.me.id;
    homeFeed.reset({ userId });
  }
  $('feed-col').scrollTo?.({ top: 0 });
  window.scrollTo({ top: 0 });
}

function renderProfileHead(userId) {
  const me = userId === state.me.id;
  const p = me ? state.me : state.people.get(userId) || postAuthorFromCache(userId) || { id: userId, displayName: 'Someone' };
  const rel = state.friends.get(userId);
  const buttons = me ? [] : [
    !p.isAnon && rel !== 'friends' && !state.me.isAnon
      ? el('button', { type: 'button', class: 'btn primary small', onclick: async () => {
        await friendAction(rel === 'incoming' ? 'accept' : rel === 'outgoing' ? 'cancel' : 'request', userId);
        renderProfileHead(userId);
      } }, rel === 'incoming' ? 'Confirm request' : rel === 'outgoing' ? 'Cancel request' : '+ Add friend')
      : null,
    rel === 'friends' ? el('span', { class: 'btn secondary small static' }, [icon('check'), 'Friends']) : null,
    el('button', { type: 'button', class: 'btn secondary small', onclick: () => openConv({ type: 'dm', id: userId }) }, [icon('message'), 'Message']),
  ];
  $('feed-head').replaceChildren(
    el('div', { class: 'profile-head' },
      el('button', { type: 'button', class: 'link-btn back-link', onclick: () => openProfile(null) }, [icon('back'), 'Back to feed']),
      el('div', { class: 'profile-main' },
        avatar(p, 'xl'),
        el('div', { class: 'profile-text' },
          el('h2', {}, p.displayName),
          el('small', {}, [p.username ? `@${p.username}` : p.isAnon ? 'Anonymous' : null, me ? 'Your posts' : activeLabel(state.people.get(userId))].filter(Boolean).join(' · '))),
        el('div', { class: 'profile-actions' }, ...buttons))));
}

function postAuthorFromCache(userId) {
  for (const p of postCache.values()) if (p.author.id === userId) return p.author;
  return null;
}

// Contacts column: friends first, otherwise whoever is online.
function renderHomeContacts() {
  if (!state.me) return;
  const others = [...state.people.values()].filter((p) => p.id !== state.me.id && !isBlocked(p.id));
  const friends = others.filter((p) => state.friends.get(p.id) === 'friends');
  const list = (friends.length ? friends : others.filter((p) => p.online))
    .sort((a, b) => b.online - a.online || a.displayName.localeCompare(b.displayName));
  $('home-contacts').replaceChildren(
    ...list.map((p) => el('li', {},
      el('button', { type: 'button', class: 'contact', title: `Chat with ${p.displayName}`,
        onclick: () => (typeof openPopup === 'function' ? openPopup({ type: 'dm', id: p.id }) : openConv({ type: 'dm', id: p.id })) },
      el('span', { class: 'avatar-wrap' }, avatar(p), el('span', { class: `dot ${p.online ? 'on' : ''}` })),
      el('span', { class: 'contact-text' },
        el('span', { class: 'contact-name' }, p.displayName),
        p.online ? null : el('small', { class: 'contact-seen' }, activeLabel(p)))))),
    list.length ? null : el('li', { class: 'empty' }, 'No one else is online right now.')
  );
}

function renderHome() {
  renderShortcuts();
  renderComposerCard();
  renderHomeContacts();
}
// called from renderLists() in chat.js (unread counts, presence, friends changed)
function renderHomeSide() {
  renderShortcuts();
  renderHomeContacts();
}

document.addEventListener('viewshown', ({ detail: view }) => {
  if (view !== 'home' || !state.me) return;
  renderHome();
  if (!homeFeed.loadedOnce) homeFeed.reset(homeFeed.query);
});

socket.on('init', () => {
  // reconnected: reload feeds that were already showing, so nothing was missed
  for (const f of feeds) if (f.loadedOnce && !(f === homeFeed && f.loading)) f.reset(f.query);
  renderHome();
});
socket.on('me', renderHome);
setInterval(() => { if (state.view === 'home') renderHomeContacts(); }, 60 * 1000);
