/* Marketplace: list things for sale (photos, price in GH₵, category, condition, pickup place),
   browse and search, and message the seller. Uses helpers from chat.js and feed.js
   (el, $, avatar, toast, socket, state, setView, openConv, emitAsync, failed, photoPicker, timeAgo). */

const market = { listings: [], categories: [], conditions: [], tab: 'all', category: null, loaded: false, stale: true };
const priceFmt = new Intl.NumberFormat('en-GH', { style: 'currency', currency: 'GHS', maximumFractionDigits: 2 });
const formatPrice = (pesewas) => (pesewas === 0 ? 'Free' : priceFmt.format(pesewas / 100).replace(/\.00$/, ''));

async function loadListings() {
  const res = await emitAsync('listings', null);
  if (failed(res)) return;
  Object.assign(market, { listings: res.listings, categories: res.categories, conditions: res.conditions, loaded: true, stale: false });
  renderMarket();
}

function renderMarket() {
  $('market-cats').replaceChildren(...market.categories.map((c) =>
    el('button', { type: 'button', class: `side-item small ${market.category === c ? 'active' : ''}`, onclick: () => {
      market.category = market.category === c ? null : c;
      renderMarket();
    } }, c)));
  document.querySelectorAll('[data-mtab]').forEach((b) => b.classList.toggle('active', b.dataset.mtab === market.tab));

  const f = $('market-search').value.trim().toLowerCase();
  const list = market.listings
    .filter((l) => (market.tab === 'mine' ? l.seller.id === state.me.id : !l.sold && !isBlocked(l.seller.id)))
    .filter((l) => !market.category || l.category === market.category)
    .filter((l) => !f || `${l.title} ${l.description} ${l.location} ${l.category}`.toLowerCase().includes(f));

  $('market-title').textContent = market.tab === 'mine' ? 'Your listings' : market.category || (f ? `Results for “${f}”` : 'Latest listings');
  $('market-grid').replaceChildren(
    ...list.map((l) => el('button', { type: 'button', class: `listing-card ${l.sold ? 'sold' : ''}`, onclick: () => openListing(l) },
      el('span', { class: 'lc-img' }, l.images[0] ? el('img', { src: picUrl(l.images[0]), alt: '', loading: 'lazy' }) : null,
        l.sold ? el('span', { class: 'lc-sold' }, 'Sold') : null),
      el('strong', { class: 'lc-price' }, formatPrice(l.price)),
      el('span', { class: 'lc-title' }, l.title),
      el('small', { class: 'lc-place' }, l.location))),
    list.length ? null : el('div', { class: 'friends-empty' }, !market.loaded ? 'Loading…'
      : market.tab === 'mine' ? 'You haven’t listed anything yet. Click “Create new listing” to sell something.'
        : 'Nothing here yet. Be the first to list something!')
  );
}

document.querySelectorAll('[data-mtab]').forEach((b) => b.addEventListener('click', () => { market.tab = b.dataset.mtab; market.category = null; renderMarket(); }));
$('market-search').addEventListener('input', renderMarket);

// ---------- listing details ----------

const listingView = $('listing-view');
function openListing(l) {
  const show = (i) => {
    $('lv-img').src = l.images[i] ? picUrl(l.images[i]) : '';
    $('lv-thumbs').querySelectorAll('button').forEach((b, j) => b.classList.toggle('active', j === i));
  };
  $('lv-thumbs').replaceChildren(...(l.images.length > 1 ? l.images : []).map((name, i) =>
    el('button', { type: 'button', class: 'lv-thumb', 'aria-label': `Photo ${i + 1}`, onclick: () => show(i) }, el('img', { src: picUrl(name), alt: '' }))));
  show(0);
  $('lv-title').textContent = l.title;
  $('lv-price').textContent = formatPrice(l.price) + (l.sold ? ' · Sold' : '');
  $('lv-meta').textContent = `Listed ${timeAgo(l.createdAt) === 'Just now' ? 'just now' : `${timeAgo(l.createdAt)} ago`} · ${l.location}`;
  $('lv-details').replaceChildren(
    el('dt', {}, 'Condition'), el('dd', {}, l.condition),
    el('dt', {}, 'Category'), el('dd', {}, l.category));
  $('lv-desc').textContent = l.description;
  $('lv-desc').hidden = !l.description;
  $('lv-seller').replaceChildren(avatar(l.seller), el('span', {}, el('strong', {}, l.seller.displayName),
    el('small', {}, activeLabel(state.people.get(l.seller.id)) || '')));

  const mine = l.seller.id === state.me.id;
  const act = (label, cls, fn) => el('button', { type: 'button', class: `btn ${cls}`, onclick: fn }, label);
  $('lv-actions').replaceChildren(...(mine
    ? [
      act(l.sold ? 'Mark as available' : 'Mark as sold', 'secondary', async () => {
        const res = await emitAsync('listing:sold', { listingId: l.id, sold: !l.sold });
        if (!failed(res)) { listingView.close(); toast(res.listing.sold ? 'Marked as sold.' : 'Listed again.'); }
      }),
      act('Delete listing', 'danger', async () => {
        if (!confirm('Delete this listing?')) return;
        if (!failed(await emitAsync('listing:delete', l.id))) listingView.close();
      }),
    ]
    : [
      act('💬 Message seller', 'primary', () => {
        listingView.close();
        openConv({ type: 'dm', id: l.seller.id });
        const input = $('input');
        input.value = `Hi! Is “${l.title}” (${formatPrice(l.price)}) still available?`;
        input.dispatchEvent(new Event('input'));
        input.focus();
      }),
      act('🚩 Report', 'secondary', () => { listingView.close(); openReport(l.seller.id); }),
    ]));
  listingView.showModal();
}
$('lv-close').addEventListener('click', () => listingView.close());
listingView.addEventListener('click', (e) => { if (e.target === listingView) listingView.close(); });

// ---------- new listing ----------

const listingDialog = $('listing-dialog');
const listingForm = $('listing-form');
const listingPhotos = photoPicker($('listing-photos'), 4);

$('listing-new').addEventListener('click', async () => {
  if (state.me.isAnon) return needsRealAccount('sell on Marketplace');
  if (!market.loaded) await loadListings();
  listingForm.reset();
  listingForm.querySelector('.error').textContent = '';
  listingPhotos.clear();
  $('listing-category').replaceChildren(el('option', { value: '' }, 'Choose…'), ...market.categories.map((c) => el('option', { value: c }, c)));
  $('listing-condition').replaceChildren(el('option', { value: '' }, 'Choose…'), ...market.conditions.map((c) => el('option', { value: c }, c)));
  listingDialog.showModal();
});
$('listing-add-photo').addEventListener('click', () => $('listing-file').click());
$('listing-file').addEventListener('change', (e) => { listingPhotos.add([...e.target.files]); e.target.value = ''; });
$('listing-cancel').addEventListener('click', () => listingDialog.close());
listingForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = listingForm.querySelector('.error');
  errorEl.textContent = '';
  const v = Object.fromEntries(new FormData(listingForm));
  if (!listingPhotos.count()) return (errorEl.textContent = 'Add at least one photo.');
  if (v.price === '' || Number(v.price) < 0) return (errorEl.textContent = 'Enter a price (0 for free).');
  const button = listingForm.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    const images = await listingPhotos.upload();
    const res = await emitAsync('listing:create', { ...v, price: Number(v.price), images });
    if (failed(res, errorEl)) return;
    listingDialog.close();
    listingPhotos.clear();
    market.tab = 'mine';
    toast('Your listing is live.');
  } catch (err) {
    errorEl.textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

// ---------- live updates ----------

socket.on('listings:changed', () => {
  market.stale = true;
  if (state.view === 'market') loadListings();
});
socket.on('init', () => { market.stale = true; if (state.view === 'market') loadListings(); });
document.addEventListener('viewshown', ({ detail: view }) => {
  if (view === 'market' && market.stale) { renderMarket(); loadListings(); }
});
