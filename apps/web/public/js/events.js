/* Events: anyone with an account can create one (title, date and time, place, details, cover
   photo); everyone can mark Going or Interested. Uses helpers from chat.js and feed.js
   (el, $, avatar, toast, socket, state, emitAsync, failed, photoPicker, richText). */

const eventsUi = { list: [], tab: 'upcoming', loaded: false, stale: true };

async function loadEvents() {
  const res = await emitAsync('events', null);
  if (failed(res)) return;
  Object.assign(eventsUi, { list: res.events, loaded: true, stale: false });
  renderEvents();
}

const fmtEventDate = (t) => new Date(t).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function eventCard(ev) {
  const d = new Date(ev.startsAt);
  const started = ev.startsAt <= Date.now();
  const mine = ev.creator.id === state.me.id;
  const rsvp = (status, label) => el('button', {
    type: 'button', class: `btn small ${ev.myStatus === status ? 'primary' : 'secondary'}`, 'aria-pressed': String(ev.myStatus === status),
    onclick: async () => {
      const res = await emitAsync('event:rsvp', { eventId: ev.id, status: ev.myStatus === status ? null : status });
      if (failed(res)) return;
      Object.assign(ev, res.event);
      renderEvents();
    },
  }, label);
  return el('article', { class: 'event-card' },
    el('div', { class: 'ev-cover', style: ev.image ? '' : `background:linear-gradient(135deg, ${colorFor(ev.id)}, ${colorFor(ev.id + 2)})` },
      ev.image ? el('img', { src: picUrl(ev.image), alt: '', loading: 'lazy' }) : null,
      el('span', { class: 'ev-cal' },
        el('small', {}, d.toLocaleDateString([], { month: 'short' }).toUpperCase()),
        el('strong', {}, String(d.getDate())))),
    el('div', { class: 'ev-body' },
      el('small', { class: `ev-when ${started ? 'live' : ''}` }, started ? `Happening now · started ${fmtEventDate(ev.startsAt)}` : fmtEventDate(ev.startsAt)),
      el('strong', { class: 'ev-title' }, ev.title),
      el('span', { class: 'ev-place' }, icon('place'), ev.place),
      ev.details ? richText(ev.details.length > 160 ? `${ev.details.slice(0, 160)}…` : ev.details, 'ev-details') : null,
      el('small', { class: 'ev-count' }, `${ev.going} going · ${ev.interested} interested · hosted by ${mine ? 'you' : ev.creator.displayName}`),
      el('div', { class: 'ev-actions' },
        rsvp('interested', ev.myStatus === 'interested' ? [icon('star'), 'Interested'] : [icon('starOutline'), 'Interested']),
        rsvp('going', ev.myStatus === 'going' ? [icon('check'), 'Going'] : 'Going'),
        mine ? el('button', { type: 'button', class: 'btn danger small', onclick: async () => {
          if (!confirm(`Cancel “${ev.title}”? It will be removed for everyone.`)) return;
          failed(await emitAsync('event:delete', ev.id));
        } }, 'Cancel event') : null)));
}

function renderEvents() {
  document.querySelectorAll('[data-etab]').forEach((b) => b.classList.toggle('active', b.dataset.etab === eventsUi.tab));
  const list = eventsUi.list.filter((ev) => !isBlocked(ev.creator.id))
    .filter((ev) => (eventsUi.tab === 'going' ? ev.myStatus === 'going' : eventsUi.tab === 'mine' ? ev.creator.id === state.me.id : true));
  const titles = { upcoming: 'Upcoming events', going: 'Events you’re going to', mine: 'Events you’re hosting' };
  const empties = {
    upcoming: 'No upcoming events.',
    going: 'You haven’t said you’re going to anything yet.',
    mine: 'You aren’t hosting any events.',
  };
  $('events-title').textContent = titles[eventsUi.tab];
  $('events-grid').replaceChildren(...list.map(eventCard),
    list.length ? null : el('div', { class: 'friends-empty' }, eventsUi.loaded ? empties[eventsUi.tab] : 'Loading…'));
}

document.querySelectorAll('[data-etab]').forEach((b) => b.addEventListener('click', () => { eventsUi.tab = b.dataset.etab; renderEvents(); }));

// ---------- create an event ----------

const eventDialog = $('event-dialog');
const eventForm = $('event-form');
let eventCover = null; // File
function setEventCover(file) {
  if (eventCover?.url) URL.revokeObjectURL(eventCover.url);
  eventCover = file ? { file, url: URL.createObjectURL(file) } : null;
  $('event-cover-img').hidden = !eventCover;
  if (eventCover) $('event-cover-img').src = eventCover.url;
  $('event-cover-label').textContent = eventCover ? 'Change cover photo' : 'Add a cover photo (optional)';
}

function openEventDialog() {
  if (state.me.isAnon) return needsRealAccount('create an event');
  eventForm.reset();
  eventForm.querySelector('.error').textContent = '';
  setEventCover(null);
  const tomorrow = new Date(Date.now() + 86400000);
  eventForm.elements.date.value = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
  eventForm.elements.date.min = new Date().toISOString().slice(0, 10);
  eventDialog.showModal();
  eventForm.elements.title.focus();
}
$('event-new').addEventListener('click', openEventDialog);
$('event-cover').addEventListener('click', () => $('event-file').click());
$('event-file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (!IMAGE_TYPES.includes(file.type)) return toast('Only PNG, JPEG, GIF or WebP images can be added.');
  if (file.size > MAX_IMAGE_BYTES) return toast('That image is over 5 MB.');
  setEventCover(file);
});
$('event-cancel').addEventListener('click', () => eventDialog.close());
eventForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = eventForm.querySelector('.error');
  errorEl.textContent = '';
  const v = Object.fromEntries(new FormData(eventForm));
  if (!v.date || !v.time) return (errorEl.textContent = 'Pick a date and time.');
  const startsAt = new Date(`${v.date}T${v.time}`).getTime(); // local time
  if (!Number.isFinite(startsAt)) return (errorEl.textContent = 'That date doesn’t look right.');
  const button = eventForm.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    const image = eventCover ? await uploadFile(eventCover.file) : null;
    const res = await emitAsync('event:create', { title: v.title, place: v.place, details: v.details, startsAt, image });
    if (failed(res, errorEl)) return;
    eventDialog.close();
    setEventCover(null);
    eventsUi.tab = 'mine';
    toast('Your event was created.');
  } catch (err) {
    errorEl.textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

// ---------- live updates ----------

let eventsReload = null;
socket.on('events:changed', () => {
  eventsUi.stale = true;
  if (state.view !== 'events') return;
  clearTimeout(eventsReload);
  eventsReload = setTimeout(loadEvents, 300);
});
socket.on('init', () => { eventsUi.stale = true; if (state.view === 'events') loadEvents(); });
document.addEventListener('viewshown', ({ detail: view }) => {
  if (view === 'events' && eventsUi.stale) { renderEvents(); loadEvents(); }
});
