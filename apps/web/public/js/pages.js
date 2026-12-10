/* Pages: public profiles for clubs, departments, halls, businesses and communities.
   Anyone can follow a Page; the person who made it can post as the Page.
   Uses helpers from chat.js and feed.js (el, $, toast, socket, state, setView, emitAsync, failed,
   Feed, pageAvatar, openComposer, richText). */

state.pages = [];
const pagesUi = { tab: 'discover', openId: null, categories: [], loaded: false, feed: null };

async function loadPages() {
  const res = await emitAsync('pages', null);
  if (failed(res)) return;
  state.pages = res.pages;
  pagesUi.categories = res.categories;
  pagesUi.loaded = true;
  renderPages();
}

function followButton(page, after) {
  if (page.ownerId === state.me.id) return el('span', { class: 'btn secondary small static' }, [icon('star'), 'Your page']);
  return el('button', { type: 'button', class: `btn small ${page.following ? 'secondary' : 'primary'}`, onclick: async (e) => {
    e.stopPropagation();
    e.currentTarget.disabled = true;
    const res = await emitAsync('page:follow', { pageId: page.id, following: !page.following });
    if (failed(res)) { e.currentTarget.disabled = false; return; }
    Object.assign(page, res.page);
    after?.();
  } }, page.following ? [icon('check'), 'Following'] : [icon('add'), 'Follow']);
}

function renderPages() {
  document.querySelectorAll('[data-ptab]').forEach((b) => b.classList.toggle('active', !pagesUi.openId && b.dataset.ptab === pagesUi.tab));
  if (pagesUi.openId) return renderPageProfile();
  const list = state.pages.filter((p) => (pagesUi.tab === 'following' ? p.following && p.ownerId !== state.me.id
    : pagesUi.tab === 'mine' ? p.ownerId === state.me.id : true));
  const titles = { discover: 'Discover Pages', following: 'Pages you follow', mine: 'Your Pages' };
  const empties = {
    discover: 'No Pages yet. Create one for your club, department or hall.',
    following: 'You aren’t following any Pages yet.',
    mine: 'You haven’t created a Page yet.',
  };
  $('pages-body').replaceChildren(
    el('div', { class: 'side-main-head' }, el('h2', {}, titles[pagesUi.tab])),
    el('div', { class: 'pages-grid' },
      ...list.map((p) => el('article', { class: 'page-card', onclick: () => openPage(p.id) },
        el('div', { class: 'page-card-cover', style: `background:${colorFor(p.id + 5)}` }),
        pageAvatar(p, 'lg'),
        el('strong', {}, p.name),
        el('small', {}, `${p.category} · ${p.followers} follower${p.followers === 1 ? '' : 's'}`),
        p.about ? el('p', {}, p.about.length > 90 ? `${p.about.slice(0, 90)}…` : p.about) : el('p'),
        followButton(p, renderPages))),
      list.length ? null : el('div', { class: 'friends-empty' }, pagesUi.loaded ? empties[pagesUi.tab] : 'Loading…'))
  );
}

// One Page: header plus its posts.
function openPage(id) {
  pagesUi.openId = id;
  if (state.view !== 'pages') setView('pages');
  renderPages();
}

async function renderPageProfile() {
  let page = state.pages.find((p) => p.id === pagesUi.openId);
  if (!page) {
    const res = await emitAsync('page:get', pagesUi.openId);
    if (failed(res)) { pagesUi.openId = null; return renderPages(); }
    page = res.page;
  }
  const mine = page.ownerId === state.me.id;
  const list = el('div', { class: 'feed' });
  const more = el('div', { class: 'feed-more' });
  $('pages-body').replaceChildren(
    el('div', { class: 'page-profile' },
      el('button', { type: 'button', class: 'link-btn back-link', onclick: () => { pagesUi.openId = null; renderPages(); } }, [icon('back'), 'All Pages']),
      el('div', { class: 'page-cover', style: `background:linear-gradient(135deg, ${colorFor(page.id + 5)}, ${colorFor(page.id + 6)})` }),
      el('div', { class: 'page-id' },
        pageAvatar(page, 'xl'),
        el('div', { class: 'page-id-text' },
          el('h2', {}, page.name),
          el('small', {}, `${page.category} · ${page.followers} follower${page.followers === 1 ? '' : 's'}`)),
        el('div', { class: 'page-id-actions' },
          mine ? el('button', { type: 'button', class: 'btn primary small', onclick: () => openComposer({ pageId: page.id }) }, [icon('edit'), 'Create post']) : null,
          followButton(page, renderPageProfile),
          mine ? el('button', { type: 'button', class: 'btn danger small', onclick: async () => {
            if (!confirm(`Delete the Page “${page.name}” and all its posts? This can’t be undone.`)) return;
            if (failed(await emitAsync('page:delete', page.id))) return;
            pagesUi.openId = null;
            toast('Page deleted.');
          } }, 'Delete Page') : null)),
      page.about ? el('div', { class: 'page-about' }, el('h3', {}, 'About'), richText(page.about)) : null),
    el('div', { class: 'page-feed' }, list, more)
  );
  if (pagesUi.feed) feeds.delete(pagesUi.feed);
  pagesUi.feed = new Feed(list, more, { pageId: page.id });
  pagesUi.feed.reset({ pageId: page.id });
}

document.querySelectorAll('[data-ptab]').forEach((b) => b.addEventListener('click', () => {
  pagesUi.tab = b.dataset.ptab;
  pagesUi.openId = null;
  renderPages();
}));

// ---------- create a Page ----------

const pageDialog = $('page-dialog');
const pageForm = $('page-form');
$('page-new').addEventListener('click', async () => {
  if (state.me.isAnon) return needsRealAccount('create a Page');
  if (!pagesUi.loaded) await loadPages();
  pageForm.reset();
  pageForm.querySelector('.error').textContent = '';
  $('page-category').replaceChildren(el('option', { value: '' }, 'Choose…'), ...pagesUi.categories.map((c) => el('option', { value: c }, c)));
  pageDialog.showModal();
});
$('page-cancel').addEventListener('click', () => pageDialog.close());
pageForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = pageForm.querySelector('.error');
  const res = await emitAsync('page:create', Object.fromEntries(new FormData(pageForm)));
  if (failed(res, errorEl)) return;
  pageDialog.close();
  state.pages.unshift(res.page);
  openPage(res.page.id);
  toast('Page created.');
});

// ---------- live updates ----------

let pagesReload = null;
socket.on('pages:changed', () => {
  // follower counts change often: refresh at most twice a second
  clearTimeout(pagesReload);
  pagesReload = setTimeout(async () => {
    const res = await emitAsync('pages', null);
    if (failed(res)) return;
    state.pages = res.pages;
    if (state.view === 'pages' && !pagesUi.openId) renderPages();
    if (pagesUi.openId && !state.pages.some((p) => p.id === pagesUi.openId)) { pagesUi.openId = null; if (state.view === 'pages') renderPages(); }
  }, 500);
});
socket.on('init', loadPages); // the composer needs your Pages to offer "post as"
document.addEventListener('viewshown', ({ detail: view }) => { if (view === 'pages') renderPages(); });
